import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;

/** 独立的示例 CLI。输入为 ID、制表符和 Base64 正文，输出为倒序的 UTF-8 NDJSON。 */
public final class MessageConverter {
    private static String convert(String line) {
        String[] parts = line.split("\t", -1);
        if (parts.length != 2 || !parts[0].matches("[a-zA-Z][a-zA-Z0-9_-]*:[0-9]+:[A-Z]{1,3}")) {
            throw new IllegalArgumentException("Invalid record id");
        }
        String message = new String(Base64.getDecoder().decode(parts[1]), StandardCharsets.UTF_8);
        String[] fields = message.split("\\|", -1);
        String start = "{\"id\":\"" + parts[0] + "\",";
        if (fields.length != 3 || !fields[0].matches("OK|[0-9]{3}") || !fields[1].matches("[0-9]{1,18}")) {
            return start + "\"status\":\"error\",\"code\":\"INVALID_RECORD\"}";
        }
        String code = fields[0].equals("OK") ? "000" : fields[0];
        String cents = new BigInteger(fields[1]).toString();
        return start + "\"status\":\"ok\",\"value\":{\"code\":\"" + code
                + "\",\"amount\":\"" + cents + "\"}}";
    }

    public static void main(String[] args) throws Exception {
        List<String> output = new ArrayList<>();
        try (var reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.US_ASCII))) {
            for (String line; (line = reader.readLine()) != null; ) {
                output.add(convert(line));
            }
        }
        Collections.reverse(output);
        for (String line : output) System.out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
        System.out.flush();
    }
}
