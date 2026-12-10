import java.io.InputStream;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.Date;
import java.sql.Driver;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.Properties;
import java.util.SplittableRandom;

/**
 * Zero-dependency Java 21 helper for the FacetDash H2 JDBC high-watermark demo.
 *
 * Automatically downloads the pure-Java H2 JDBC driver JAR (~2.5 MB) into flow/drivers/
 * if not already present, then creates or incrementally appends rows to sources/music_store.mv.db.
 *
 * Usage (from the facetdash/ root or project folder):
 *   java projects/demo_jdbc_store/flow/sources/StoreDb.java --init
 *   java projects/demo_jdbc_store/flow/sources/StoreDb.java --init --rows 2500
 *   java projects/demo_jdbc_store/flow/sources/StoreDb.java --append 250
 */
public class StoreDb {
    private static final String H2_VERSION = "2.3.232";
    private static final String H2_JAR_NAME = "h2-" + H2_VERSION + ".jar";
    private static final String H2_JAR_SHA256 =
        "8dae62d22db8982c3dcb3826edb9c727c5d302063a67eef7d63d82de401f07d3";
    private static final String H2_MAVEN_URL =
        "https://repo1.maven.org/maven2/com/h2database/h2/" + H2_VERSION + "/" + H2_JAR_NAME;

    private static final String[] GENRES = {
        "Rock", "Electronic", "Jazz", "Indie", "Classical", "Hip-Hop", "Pop", "Blues", "Soundtracks", "Metal"
    };
    private static final String[][] ARTISTS_BY_GENRE = {
        {"Arctic Echoes", "Red Horizon", "Velvet Static"},
        {"Neon Pulse", "Klangwerk", "Subzero Drift"},
        {"Blue Note Quartet", "Harbor Trio", "Miles Ahead Ensemble"},
        {"Paper Lanterns", "Glass Meadow", "Coastal Radio"},
        {"Nordic Chamber", "Vienna Strings", "Aurora Philharmonic"},
        {"Metro Rhyme", "Concrete Beats", "Cipher Collective"},
        {"Starlight Pop", "Silver Lining", "Daydream Club"},
        {"Delta Crossroads", "Muddy Creek", "Smokestack Blues"},
        {"Cinema Orchestra", "Orbital Score", "Horizon Themes"},
        {"Iron Foundry", "Obsidian Riff", "Thunder Forge"}
    };
    private static final String[] ALBUM_WORDS = {
        "Midnight", "Electric", "Solstice", "Echoes", "Horizon", "Velocity", "Mirage", "Sessions", "Chronicles", "Resonance"
    };
    private static final String[] TRACK_WORDS = {
        "Signal", "Overture", "Drift", "Static", "Runway", "Refraction", "Pulse", "Skyline",
        "Nocturne", "Momentum", "Harbor", "Frequency", "Catalyst", "Mirage", "Encore", "Voyage"
    };
    private static final String[] MEDIA_TYPES = {"Lossless FLAC", "AAC 256kbps", "Vinyl Edition", "MP3 320kbps"};
    private static final String[][] LOCATIONS = {
        {"Netherlands", "Amsterdam"}, {"Netherlands", "Utrecht"}, {"Germany", "Berlin"}, {"Germany", "Munich"},
        {"United States", "New York"}, {"United States", "Austin"}, {"United Kingdom", "London"},
        {"France", "Paris"}, {"Sweden", "Stockholm"}, {"Canada", "Toronto"}, {"Japan", "Tokyo"}, {"Australia", "Sydney"}
    };
    private static final String[] FIRST_NAMES = {
        "Emma", "Liam", "Sanne", "Daan", "Noah", "Lotte", "Maya", "Lucas", "Sofia", "Bram", "Hannah", "Oliver"
    };
    private static final String[] LAST_NAMES = {
        "de Vries", "Bakker", "Carter", "Meyer", "Patel", "Jansen", "Brooks", "Morales", "Chen", "Visser", "Grant", "Kim"
    };

    public static void main(String[] args) throws Exception {
        boolean appendMode = false;
        int rowCount = 2500;
        String explicitFlowDir = null;

        for (int i = 0; i < args.length; i++) {
            switch (args[i]) {
                case "--init" -> appendMode = false;
                case "--append" -> {
                    appendMode = true;
                    if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
                        rowCount = Integer.parseInt(args[++i]);
                    } else {
                        rowCount = 250;
                    }
                }
                case "--rows" -> {
                    if (i + 1 < args.length) rowCount = Integer.parseInt(args[++i]);
                }
                case "--flow-dir" -> {
                    if (i + 1 < args.length) explicitFlowDir = args[++i];
                }
            }
        }

        Path flowDir = resolveFlowDir(explicitFlowDir);
        Path sourcesDir = flowDir.resolve("sources");
        Path driversDir = flowDir.resolve("drivers");
        Files.createDirectories(sourcesDir);
        Files.createDirectories(driversDir);

        Path h2Jar = ensureH2Driver(driversDir);
        String dbBase = sourcesDir.resolve("music_store").toAbsolutePath().normalize().toString().replace('\\', '/');
        String jdbcUrl = "jdbc:h2:file:" + dbBase + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE";

        try (URLClassLoader loader = new URLClassLoader(new URL[]{h2Jar.toUri().toURL()}, StoreDb.class.getClassLoader())) {
            Driver driver = (Driver) loader.loadClass("org.h2.Driver").getDeclaredConstructor().newInstance();
            Properties props = new Properties();
            props.setProperty("user", "sa");
            props.setProperty("password", "");

            try (Connection conn = driver.connect(jdbcUrl, props)) {
                conn.setAutoCommit(false);
                if (!appendMode) {
                    initDatabase(conn, rowCount);
                } else {
                    appendIncrementalRows(conn, rowCount);
                }
                conn.commit();
            }
        }
    }

    private static Path resolveFlowDir(String explicit) {
        if (explicit != null && !explicit.isBlank()) {
            return Paths.get(explicit).toAbsolutePath().normalize();
        }
        Path cwd = Paths.get("").toAbsolutePath().normalize();
        Path[] candidates = {
            cwd.resolve("projects/demo_jdbc_store/flow"),
            cwd.resolve("sample-projects/demo_jdbc_store/flow"),
            cwd.resolve("flow"),
            cwd.getParent() != null ? cwd.getParent() : cwd,
            cwd
        };
        for (Path c : candidates) {
            if (Files.isRegularFile(c.resolve("flow.yaml"))) {
                return c.toAbsolutePath().normalize();
            }
        }
        throw new IllegalStateException("Could not locate demo_jdbc_store/flow/flow.yaml. Pass --flow-dir <path>.");
    }

    private static Path ensureH2Driver(Path driversDir) throws Exception {
        try (var stream = Files.list(driversDir)) {
            var existing = stream
                .filter(p -> p.getFileName().toString().toLowerCase().startsWith("h2-") && p.getFileName().toString().endsWith(".jar"))
                .findFirst();
            if (existing.isPresent()) return existing.get();
        }
        Path target = driversDir.resolve(H2_JAR_NAME);
        Path tempFile = driversDir.resolve(H2_JAR_NAME + ".part");
        System.out.println("Downloading H2 JDBC driver -> " + target);
        HttpClient client = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(15))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(H2_MAVEN_URL)).GET().build();
        HttpResponse<InputStream> resp = client.send(req, HttpResponse.BodyHandlers.ofInputStream());
        if (resp.statusCode() != 200) {
            throw new IllegalStateException("Failed to download H2 driver (HTTP " + resp.statusCode() + ") from " + H2_MAVEN_URL);
        }
        try (InputStream in = resp.body()) {
            Files.copy(in, tempFile, StandardCopyOption.REPLACE_EXISTING);
        }
        String actualSha256 = sha256Hex(tempFile);
        if (!H2_JAR_SHA256.equalsIgnoreCase(actualSha256)) {
            Files.deleteIfExists(tempFile);
            throw new SecurityException(
                "SHA-256 verification failed for " + H2_JAR_NAME + ": expected " + H2_JAR_SHA256 + ", got " + actualSha256
            );
        }
        Files.move(tempFile, target, StandardCopyOption.REPLACE_EXISTING);
        return target;
    }

    private static String sha256Hex(Path file) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = Files.newInputStream(file)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder(64);
        for (byte b : md.digest()) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static void initDatabase(Connection conn, int targetLines) throws Exception {
        try (Statement st = conn.createStatement()) {
            st.execute("DROP TABLE IF EXISTS invoice_lines");
            st.execute("DROP TABLE IF EXISTS invoices");
            st.execute("DROP TABLE IF EXISTS customers");
            st.execute("DROP TABLE IF EXISTS tracks");
            st.execute("DROP TABLE IF EXISTS albums");
            st.execute("DROP TABLE IF EXISTS artists");
            st.execute("DROP TABLE IF EXISTS genres");

            st.execute("CREATE TABLE genres (genre_id INT PRIMARY KEY, name VARCHAR(80) NOT NULL)");
            st.execute("CREATE TABLE artists (artist_id INT PRIMARY KEY, name VARCHAR(120) NOT NULL, genre_id INT NOT NULL REFERENCES genres(genre_id))");
            st.execute("CREATE TABLE albums (album_id INT PRIMARY KEY, title VARCHAR(160) NOT NULL, artist_id INT NOT NULL REFERENCES artists(artist_id), release_year INT NOT NULL)");
            st.execute("CREATE TABLE tracks (track_id INT PRIMARY KEY, name VARCHAR(160) NOT NULL, album_id INT NOT NULL REFERENCES albums(album_id), media_type VARCHAR(40) NOT NULL, unit_price DECIMAL(10,2) NOT NULL, duration_sec INT NOT NULL)");
            st.execute("CREATE TABLE customers (customer_id INT PRIMARY KEY, full_name VARCHAR(120) NOT NULL, country VARCHAR(80) NOT NULL, city VARCHAR(80) NOT NULL)");
            st.execute("CREATE TABLE invoices (invoice_id INT PRIMARY KEY, customer_id INT NOT NULL REFERENCES customers(customer_id), invoice_date DATE NOT NULL, updated_at TIMESTAMP NOT NULL)");
            st.execute("CREATE TABLE invoice_lines (line_id INT PRIMARY KEY, invoice_id INT NOT NULL REFERENCES invoices(invoice_id), track_id INT NOT NULL REFERENCES tracks(track_id), unit_price DECIMAL(10,2) NOT NULL, quantity INT NOT NULL)");
            st.execute("CREATE INDEX idx_invoices_updated_at ON invoices(updated_at)");
        }

        SplittableRandom rng = new SplittableRandom(101L);

        try (PreparedStatement ps = conn.prepareStatement("INSERT INTO genres VALUES (?, ?)")) {
            for (int g = 0; g < GENRES.length; g++) {
                ps.setInt(1, g + 1);
                ps.setString(2, GENRES[g]);
                ps.addBatch();
            }
            ps.executeBatch();
        }

        int artistId = 0;
        try (PreparedStatement ps = conn.prepareStatement("INSERT INTO artists VALUES (?, ?, ?)")) {
            for (int g = 0; g < GENRES.length; g++) {
                for (String artist : ARTISTS_BY_GENRE[g]) {
                    ps.setInt(1, ++artistId);
                    ps.setString(2, artist);
                    ps.setInt(3, g + 1);
                    ps.addBatch();
                }
            }
            ps.executeBatch();
        }

        int albumId = 0;
        try (PreparedStatement ps = conn.prepareStatement("INSERT INTO albums VALUES (?, ?, ?, ?)")) {
            for (int a = 1; a <= artistId; a++) {
                for (int k = 0; k < 2; k++) {
                    String title = ALBUM_WORDS[(a + k * 3) % ALBUM_WORDS.length] + " " + ALBUM_WORDS[(a * 2 + k + 4) % ALBUM_WORDS.length];
                    ps.setInt(1, ++albumId);
                    ps.setString(2, title);
                    ps.setInt(3, a);
                    ps.setInt(4, 2016 + (a + k) % 10);
                    ps.addBatch();
                }
            }
            ps.executeBatch();
        }

        int trackId = 0;
        double[] trackPrices = new double[albumId * 4 + 1];
        try (PreparedStatement ps = conn.prepareStatement("INSERT INTO tracks VALUES (?, ?, ?, ?, ?, ?)")) {
            for (int al = 1; al <= albumId; al++) {
                for (int t = 0; t < 4; t++) {
                    trackId++;
                    String name = TRACK_WORDS[(al + t * 5) % TRACK_WORDS.length] + " " + (t + 1);
                    String media = MEDIA_TYPES[(al + t) % MEDIA_TYPES.length];
                    double price = media.startsWith("Vinyl") ? 24.99 : (media.startsWith("Lossless") ? 2.49 : 1.29);
                    trackPrices[trackId] = price;
                    ps.setInt(1, trackId);
                    ps.setString(2, name);
                    ps.setInt(3, al);
                    ps.setString(4, media);
                    ps.setDouble(5, price);
                    ps.setInt(6, 175 + rng.nextInt(190));
                    ps.addBatch();
                }
            }
            ps.executeBatch();
        }

        int customerCount = 180;
        try (PreparedStatement ps = conn.prepareStatement("INSERT INTO customers VALUES (?, ?, ?, ?)")) {
            for (int c = 1; c <= customerCount; c++) {
                String name = FIRST_NAMES[c % FIRST_NAMES.length] + " " + LAST_NAMES[(c * 3) % LAST_NAMES.length];
                String[] loc = LOCATIONS[rng.nextInt(LOCATIONS.length)];
                ps.setInt(1, c);
                ps.setString(2, name);
                ps.setString(3, loc[0]);
                ps.setString(4, loc[1]);
                ps.addBatch();
            }
            ps.executeBatch();
        }

        LocalDateTime startTs = LocalDateTime.of(2025, 1, 1, 9, 0, 0);
        LocalDateTime endTs = LocalDateTime.of(2026, 6, 30, 18, 0, 0);
        long spanSeconds = Duration.between(startTs, endTs).getSeconds();

        int invoiceId = 0;
        int lineId = 0;
        try (
            PreparedStatement psInv = conn.prepareStatement("INSERT INTO invoices VALUES (?, ?, ?, ?)");
            PreparedStatement psLine = conn.prepareStatement("INSERT INTO invoice_lines VALUES (?, ?, ?, ?, ?)")
        ) {
            while (lineId < targetLines) {
                invoiceId++;
                int custId = 1 + rng.nextInt(customerCount);
                long offsetSec = (long) ((double) lineId / Math.max(1, targetLines) * spanSeconds);
                LocalDateTime updatedAt = startTs.plusSeconds(offsetSec);
                LocalDate invDate = updatedAt.toLocalDate();

                psInv.setInt(1, invoiceId);
                psInv.setInt(2, custId);
                psInv.setDate(3, Date.valueOf(invDate));
                psInv.setTimestamp(4, Timestamp.valueOf(updatedAt));
                psInv.addBatch();

                int itemsInInvoice = Math.min(targetLines - lineId, 1 + rng.nextInt(4));
                for (int k = 0; k < itemsInInvoice; k++) {
                    lineId++;
                    int tr = 1 + rng.nextInt(trackId);
                    int qty = 1 + (rng.nextInt(100) < 82 ? 0 : rng.nextInt(3));
                    psLine.setInt(1, lineId);
                    psLine.setInt(2, invoiceId);
                    psLine.setInt(3, tr);
                    psLine.setDouble(4, trackPrices[tr]);
                    psLine.setInt(5, qty);
                    psLine.addBatch();
                }
            }
            psInv.executeBatch();
            psLine.executeBatch();
        }

        System.out.printf("Initialized H2 Music Store DB: %d invoices, %d invoice_lines (max updated_at: %s)%n",
            invoiceId, lineId, endTs);
    }

    private static void appendIncrementalRows(Connection conn, int rowsToAdd) throws Exception {
        int maxInvId;
        int maxLineId;
        int maxTrackId;
        int maxCustId;
        LocalDateTime maxUpdatedAt;

        try (Statement st = conn.createStatement()) {
            try (ResultSet rs = st.executeQuery("SELECT COALESCE(MAX(invoice_id), 0), MAX(updated_at) FROM invoices")) {
                rs.next();
                maxInvId = rs.getInt(1);
                Timestamp ts = rs.getTimestamp(2);
                maxUpdatedAt = ts != null ? ts.toLocalDateTime() : LocalDateTime.of(2026, 6, 30, 18, 0, 0);
            }
            try (ResultSet rs = st.executeQuery("SELECT COALESCE(MAX(line_id), 0) FROM invoice_lines")) {
                rs.next();
                maxLineId = rs.getInt(1);
            }
            try (ResultSet rs = st.executeQuery("SELECT COALESCE(MAX(track_id), 1) FROM tracks")) {
                rs.next();
                maxTrackId = rs.getInt(1);
            }
            try (ResultSet rs = st.executeQuery("SELECT COALESCE(MAX(customer_id), 1) FROM customers")) {
                rs.next();
                maxCustId = rs.getInt(1);
            }
        }

        double[] trackPrices = new double[maxTrackId + 1];
        try (Statement st = conn.createStatement(); ResultSet rs = st.executeQuery("SELECT track_id, unit_price FROM tracks")) {
            while (rs.next()) {
                trackPrices[rs.getInt(1)] = rs.getDouble(2);
            }
        }

        SplittableRandom rng = new SplittableRandom(System.nanoTime());
        int invId = maxInvId;
        int lineId = maxLineId;
        int addedLines = 0;
        LocalDateTime curTs = maxUpdatedAt.plusHours(1);

        try (
            PreparedStatement psInv = conn.prepareStatement("INSERT INTO invoices VALUES (?, ?, ?, ?)");
            PreparedStatement psLine = conn.prepareStatement("INSERT INTO invoice_lines VALUES (?, ?, ?, ?, ?)")
        ) {
            while (addedLines < rowsToAdd) {
                invId++;
                curTs = curTs.plusMinutes(45);
                psInv.setInt(1, invId);
                psInv.setInt(2, 1 + rng.nextInt(maxCustId));
                psInv.setDate(3, Date.valueOf(curTs.toLocalDate()));
                psInv.setTimestamp(4, Timestamp.valueOf(curTs));
                psInv.addBatch();

                int items = Math.min(rowsToAdd - addedLines, 1 + rng.nextInt(3));
                for (int k = 0; k < items; k++) {
                    lineId++;
                    addedLines++;
                    int tr = 1 + rng.nextInt(maxTrackId);
                    int qty = 1 + (rng.nextInt(100) < 82 ? 0 : rng.nextInt(3));
                    psLine.setInt(1, lineId);
                    psLine.setInt(2, invId);
                    psLine.setInt(3, tr);
                    psLine.setDouble(4, trackPrices[tr]);
                    psLine.setInt(5, qty);
                    psLine.addBatch();
                }
            }
            psInv.executeBatch();
            psLine.executeBatch();
        }

        System.out.printf("Appended %d new invoice_lines across %d new invoices (new max updated_at: %s)%n",
            addedLines, invId - maxInvId, curTs);
    }
}
