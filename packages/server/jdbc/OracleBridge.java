import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.sql.Blob;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.sql.Types;
import java.text.SimpleDateFormat;
import java.time.OffsetDateTime;
import java.util.Base64;
import java.util.Date;
import java.util.Properties;
import java.util.TimeZone;

/**
 * One-shot ojdbc8 bridge for Oracle connections (24 §1). The Node side sends base64 lines on stdin and reads JSON
 * lines on stdout: the server version, the column labels, one row per line, then the truncation flag. Exit codes: 10
 * connect or initialise, 11 timeout, 12 write rejection, 13 other query failure.
 */
public final class OracleBridge {
    private static final int BINARY_PREVIEW_BYTES = 64;
    /** Oracle JDBC type codes returned by ResultSetMetaData for time-zone timestamps. */
    private static final int ORACLE_TIMESTAMPTZ = -101;
    private static final int ORACLE_TIMESTAMPLTZ = -102;

    private static String read(BufferedReader input) throws Exception {
        return new String(Base64.getDecoder().decode(input.readLine()), StandardCharsets.UTF_8);
    }

    private static ResultSet query(Statement statement, String sql, String parameter) throws SQLException {
        if (statement instanceof PreparedStatement) {
            PreparedStatement prepared = (PreparedStatement) statement;
            prepared.setString(1, parameter);
            return prepared.executeQuery();
        }
        return statement.executeQuery(sql);
    }

    private static String json(String value) {
        if (value == null) return "null";
        StringBuilder result = new StringBuilder("\"");
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (character == '"' || character == '\\') result.append('\\').append(character);
            else if (character < 32) result.append(String.format("\\u%04x", (int) character));
            else result.append(character);
        }
        return result.append('"').toString();
    }

    private static String hex(byte[] bytes, long totalLength) {
        int shown = Math.min(bytes.length, BINARY_PREVIEW_BYTES);
        StringBuilder result = new StringBuilder("0x");
        for (int index = 0; index < shown; index++) {
            result.append(String.format("%02x", bytes[index] & 0xff));
        }
        if (totalLength > BINARY_PREVIEW_BYTES) result.append('…');
        return result.toString();
    }

    private static String wallClock(Date value, boolean milliseconds) {
        SimpleDateFormat format = new SimpleDateFormat(milliseconds ? "yyyy-MM-dd HH:mm:ss.SSS" : "yyyy-MM-dd HH:mm:ss");
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return format.format(value);
    }

    private static boolean timedOut(SQLException error) {
        if (error instanceof SQLTimeoutException || error.getErrorCode() == 1013) return true;
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof SocketTimeoutException) return true;
            String message = cause.getMessage();
            if (message != null && (message.contains("Socket read timed out") || message.contains("Read timed out"))) {
                return true;
            }
        }
        return false;
    }

    /** Reads each column exactly once: Oracle LONG columns (e.g. DATA_DEFAULT) close their stream after one read. */
    private static String value(ResultSet rows, int column, int type) throws SQLException {
        switch (type) {
            case Types.NUMERIC:
            case Types.DECIMAL:
            case Types.BIGINT:
            case Types.INTEGER:
            case Types.SMALLINT:
            case Types.TINYINT:
            case Types.REAL:
            case Types.FLOAT:
            case Types.DOUBLE: {
                // NUMBER keeps its exact text; a JavaScript number would lose precision.
                String text = rows.getString(column);
                return text == null ? "null" : json(text);
            }
            case Types.DATE: {
                Timestamp timestamp = rows.getTimestamp(column);
                return timestamp == null ? "null" : json(wallClock(timestamp, false));
            }
            case Types.TIMESTAMP: {
                Timestamp timestamp = rows.getTimestamp(column);
                return timestamp == null ? "null" : json(wallClock(timestamp, true));
            }
            case Types.TIMESTAMP_WITH_TIMEZONE:
            case ORACLE_TIMESTAMPTZ: {
                OffsetDateTime offsetDateTime = rows.getObject(column, OffsetDateTime.class);
                return offsetDateTime == null ? "null" : json(offsetDateTime.toInstant().toString());
            }
            case ORACLE_TIMESTAMPLTZ: {
                Timestamp timestamp = rows.getTimestamp(column);
                return timestamp == null ? "null" : json(timestamp.toInstant().toString());
            }
            case Types.BLOB: {
                Blob blob = rows.getBlob(column);
                if (blob == null) return "null";
                try {
                    long total = blob.length();
                    int read = (int) Math.min(total, BINARY_PREVIEW_BYTES + 1L);
                    byte[] bytes = read == 0 ? new byte[0] : blob.getBytes(1L, read);
                    return json(hex(bytes, total));
                } finally {
                    blob.free();
                }
            }
            case Types.BINARY:
            case Types.VARBINARY:
            case Types.LONGVARBINARY: {
                byte[] bytes = rows.getBytes(column);
                return bytes == null ? "null" : json(hex(bytes, bytes.length));
            }
            case Types.BOOLEAN:
            case Types.BIT: {
                boolean flag = rows.getBoolean(column);
                return rows.wasNull() ? "null" : Boolean.toString(flag);
            }
            default: {
                String text = rows.getString(column);
                return text == null ? "null" : json(text);
            }
        }
    }

    public static void main(String[] args) throws Exception {
        // Fix the JVM zone to UTC before connecting so DATE / TIMESTAMP formatting avoids DST shifts
        // and TIMESTAMP WITH LOCAL TIME ZONE resolves deterministically to UTC.
        TimeZone.setDefault(TimeZone.getTimeZone("UTC"));
        BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String url = read(input);
        Properties properties = new Properties();
        properties.setProperty("user", read(input));
        properties.setProperty("password", read(input));
        properties.setProperty("oracle.net.CONNECT_TIMEOUT", read(input));
        properties.setProperty("oracle.jdbc.ReadTimeout", read(input));
        properties.setProperty("oracle.jdbc.mapDateToTimestamp", "false");
        int queryTimeoutMs = Integer.parseInt(read(input));
        if (url.startsWith("jdbc:oracle:thin:@tcps://")) {
            properties.setProperty("oracle.net.ssl_server_dn_match", "true");
        }
        int maxRows = Integer.parseInt(read(input));
        String sql = read(input);
        boolean parameterized = Boolean.parseBoolean(read(input));
        PrintWriter output = new PrintWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8), true);
        Class.forName("oracle.jdbc.OracleDriver");
        boolean connected = false;
        try (Connection connection = DriverManager.getConnection(url, properties)) {
            connected = true;
            connection.setAutoCommit(false);
            try (Statement guard = connection.createStatement()) {
                guard.execute("SET TRANSACTION READ ONLY");
            }
            output.println(json(connection.getMetaData().getDatabaseProductVersion()));
            try (Statement statement = parameterized ? connection.prepareStatement(sql) : connection.createStatement()) {
                statement.setQueryTimeout((queryTimeoutMs + 999) / 1000);
                try (ResultSet rows = query(statement, sql, parameterized ? read(input) : null)) {
                    ResultSetMetaData metadata = rows.getMetaData();
                    int count = metadata.getColumnCount();
                    StringBuilder header = new StringBuilder("[");
                    for (int column = 1; column <= count; column++) {
                        if (column > 1) header.append(',');
                        header.append(json(metadata.getColumnLabel(column)));
                    }
                    output.println(header.append(']'));
                    int emitted = 0;
                    while (rows.next()) {
                        if (maxRows > 0 && emitted == maxRows) {
                            output.println("true");
                            output.flush();
                            // Closing the result set would read the rest of the statement; exit instead.
                            System.exit(0);
                        }
                        StringBuilder row = new StringBuilder("[");
                        for (int column = 1; column <= count; column++) {
                            if (column > 1) row.append(',');
                            row.append(value(rows, column, metadata.getColumnType(column)));
                        }
                        output.println(row.append(']'));
                        emitted++;
                    }
                    output.println("false");
                    output.flush();
                }
            }
        } catch (SQLException error) {
            System.err.println(error.getMessage());
            if (!connected) System.exit(10);
            if (timedOut(error)) System.exit(11);
            int code = error.getErrorCode();
            if (code == 1456 || code == 14551 || code == 14552) System.exit(12);
            System.exit(13);
        } catch (Exception error) {
            System.err.println(error.getMessage());
            System.exit(connected ? 13 : 10);
        }
    }
}
