import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.sql.Statement;
import java.sql.Types;
import java.text.SimpleDateFormat;
import java.util.Base64;
import java.util.Date;
import java.util.Properties;

/**
 * One-shot ojdbc8 bridge for Oracle connections (24 §1). The Node side sends base64 lines on stdin and reads JSON
 * lines on stdout: the server version, the column labels, one row per line, then the truncation flag. Exit codes: 10
 * connect or initialise, 11 timeout, 12 write rejection, 13 other query failure.
 */
public final class OracleBridge {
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

    private static String hex(byte[] bytes) {
        int shown = Math.min(bytes.length, 64);
        StringBuilder result = new StringBuilder("0x");
        for (int index = 0; index < shown; index++) {
            result.append(String.format("%02x", bytes[index] & 0xff));
        }
        if (bytes.length > shown) result.append('…');
        return result.toString();
    }

    private static String wallClock(Date value, boolean milliseconds) {
        return new SimpleDateFormat(milliseconds ? "yyyy-MM-dd HH:mm:ss.SSS" : "yyyy-MM-dd HH:mm:ss").format(value);
    }

    private static boolean timedOut(SQLException error) {
        if (error instanceof SQLTimeoutException || error.getErrorCode() == 1013) return true;
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause.getMessage() != null && cause.getMessage().contains("Socket read timed out")) return true;
        }
        return false;
    }

    private static String value(ResultSet rows, int column, int type) throws SQLException {
        if (rows.getObject(column) == null) return "null";
        switch (type) {
            case Types.NUMERIC:
            case Types.DECIMAL:
            case Types.BIGINT:
            case Types.INTEGER:
            case Types.SMALLINT:
            case Types.TINYINT:
            case Types.REAL:
            case Types.FLOAT:
            case Types.DOUBLE:
                // NUMBER keeps its exact text; a JavaScript number would lose precision.
                return json(rows.getString(column));
            case Types.DATE:
                return json(wallClock(rows.getTimestamp(column), false));
            case Types.TIMESTAMP:
                return json(wallClock(rows.getTimestamp(column), true));
            case Types.TIMESTAMP_WITH_TIMEZONE:
                return json(rows.getTimestamp(column).toInstant().toString());
            case Types.BINARY:
            case Types.VARBINARY:
            case Types.BLOB:
            case Types.LONGVARBINARY:
                return json(hex(rows.getBytes(column)));
            case Types.BOOLEAN:
            case Types.BIT:
                return Boolean.toString(rows.getBoolean(column));
            default:
                return json(rows.getString(column));
        }
    }

    public static void main(String[] args) throws Exception {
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
                }
            }
        } catch (SQLException error) {
            System.err.println(error.getMessage());
            if (!connected) System.exit(10);
            if (timedOut(error)) System.exit(11);
            if (error.getErrorCode() == 1456 || error.getErrorCode() == 14551) System.exit(12);
            System.exit(13);
        } catch (Exception error) {
            System.err.println(error.getMessage());
            System.exit(connected ? 13 : 10);
        }
    }
}
