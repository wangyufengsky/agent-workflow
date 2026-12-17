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
import java.util.Base64;
import java.util.Properties;

public final class ClickHouseBridge {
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

    public static void main(String[] args) throws Exception {
        BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String url = read(input);
        Properties properties = new Properties();
        String database = read(input);
        if (!database.isEmpty()) properties.setProperty("database", database);
        properties.setProperty("user", read(input));
        properties.setProperty("password", read(input));
        properties.setProperty("connection_timeout", read(input));
        properties.setProperty("socket_timeout", read(input));
        properties.setProperty("compress", "false");
        // readonly=1 的账号不能修改配置档中的执行时限。
        properties.setProperty("clickhouse_setting_readonly", "1");
        int maxRows = Integer.parseInt(read(input));
        String sql = read(input);
        boolean parameterized = Boolean.parseBoolean(read(input));
        PrintWriter output = new PrintWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8), true);
        Class.forName("com.clickhouse.jdbc.Driver");
        boolean connected = false;
        try (Connection connection = DriverManager.getConnection(url, properties)) {
            connected = true;
            try (Statement statement = parameterized ? connection.prepareStatement(sql) : connection.createStatement()) {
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
                            // JDBC 关闭结果集时会读完 HTTP 响应。由一次性桥接进程退出直接断开连接。
                            System.exit(0);
                        }
                        StringBuilder row = new StringBuilder("[");
                        for (int column = 1; column <= count; column++) {
                            if (column > 1) row.append(',');
                            Object value = rows.getObject(column);
                            if (value instanceof Byte || value instanceof Short || value instanceof Integer ||
                                value instanceof Boolean ||
                                (value instanceof Double && Double.isFinite((Double) value)) ||
                                (value instanceof Float && Float.isFinite((Float) value))) {
                                row.append(value);
                            } else {
                                row.append(json(rows.getString(column)));
                            }
                        }
                        output.println(row.append(']'));
                        emitted++;
                    }
                    output.println("false");
                }
            }
        } catch (SQLException error) {
            if (!connected) System.exit(10);
            if (error instanceof SQLTimeoutException || error.getErrorCode() == 159) System.exit(11);
            if (error.getErrorCode() == 164) System.exit(12);
            System.exit(13);
        }
    }
}
