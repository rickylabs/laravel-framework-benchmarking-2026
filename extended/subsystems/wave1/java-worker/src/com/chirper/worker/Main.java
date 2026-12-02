package com.chirper.worker;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class Main {
    private static final int DEFAULT_ITERATIONS = 2_000_000;
    private static final long DEFAULT_DELAY_MS = 10L;
    private static final Pattern ITERATIONS_PATTERN = Pattern.compile("\"iterations\"\\s*:\\s*(-?\\d+)");
    private static final Pattern DELAY_PATTERN = Pattern.compile("\"delayMs\"\\s*:\\s*(-?\\d+)");

    private final String workerMode;
    private final ExecutorService cpuPool;
    private final AtomicLong cpuCompleted = new AtomicLong();
    private final AtomicLong ioCompleted = new AtomicLong();
    private final AtomicLong activeWorkers = new AtomicLong();

    private Main(String workerMode, int poolSize) {
        this.workerMode = workerMode;
        this.cpuPool = "in-process".equalsIgnoreCase(workerMode)
                ? null
                : Executors.newFixedThreadPool(poolSize);
    }

    private record CpuResult(long digest, double durationMs) {}

    private CpuResult executeCpu(int iterations) {
        activeWorkers.incrementAndGet();
        long started = System.nanoTime();
        try {
            int h = 0x811c9dc5;
            for (int i = 0; i < iterations; i++) {
                h ^= i;
                h *= 0x01000193;
                h ^= h >>> 13;
            }
            double elapsedMs = (System.nanoTime() - started) / 1_000_000.0;
            cpuCompleted.incrementAndGet();
            return new CpuResult(Integer.toUnsignedLong(h), elapsedMs);
        } finally {
            activeWorkers.decrementAndGet();
        }
    }

    private static String envString(String name, String fallback) {
        String val = System.getenv(name);
        return (val != null && !val.isEmpty()) ? val : fallback;
    }

    private static int envInt(String name, int fallback) {
        String val = System.getenv(name);
        if (val != null && !val.isEmpty()) {
            try {
                int parsed = Integer.parseInt(val);
                if (parsed > 0) {
                    return parsed;
                }
            } catch (NumberFormatException ignored) {
            }
        }
        return fallback;
    }

    private static String readBody(HttpExchange exchange) throws IOException {
        try (InputStream is = exchange.getRequestBody()) {
            return new String(is.readAllBytes(), StandardCharsets.UTF_8).trim();
        }
    }

    private static long extractLong(String json, Pattern pattern, long fallback) {
        if (json.isEmpty()) {
            return fallback;
        }
        Matcher m = pattern.matcher(json);
        if (!m.find()) {
            return fallback;
        }
        try {
            long parsed = Long.parseLong(m.group(1));
            return parsed >= 0 ? parsed : fallback;
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }

    private static void writeJson(HttpExchange exchange, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytes);
        }
    }

    private static String jsonEscape(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    public static void main(String[] args) throws Exception {
        int port = envInt("PORT", 8000);
        String workerMode = envString("WORKER_MODE", "native-pool");
        int poolSize = envInt("WORKER_POOL_SIZE", 4);
        Main app = new Main(workerMode, poolSize);

        HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 4096);
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());

        server.createContext("/up", exchange -> {
            if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
                writeJson(exchange, 405, "{\"error\":\"method not allowed\"}");
                return;
            }
            writeJson(exchange, 200, "{\"ok\":true}");
        });

        server.createContext("/stats", exchange -> {
            if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
                writeJson(exchange, 405, "{\"error\":\"method not allowed\"}");
                return;
            }
            String body = String.format(
                    Locale.ROOT,
                    "{\"cpuCompleted\":%d,\"ioCompleted\":%d,\"activeWorkers\":%d,\"workerMode\":\"%s\"}",
                    app.cpuCompleted.get(),
                    app.ioCompleted.get(),
                    app.activeWorkers.get(),
                    jsonEscape(app.workerMode));
            writeJson(exchange, 200, body);
        });

        server.createContext("/jobs/cpu", exchange -> {
            if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
                writeJson(exchange, 405, "{\"error\":\"method not allowed\"}");
                return;
            }
            String reqBody = readBody(exchange);
            if (!reqBody.isEmpty() && (!reqBody.startsWith("{") || !reqBody.endsWith("}"))) {
                writeJson(exchange, 400, "{\"error\":\"invalid json\"}");
                return;
            }
            int iterations = (int) Math.min(Integer.MAX_VALUE, extractLong(reqBody, ITERATIONS_PATTERN, DEFAULT_ITERATIONS));

            CpuResult res;
            if (app.cpuPool == null) {
                res = app.executeCpu(iterations);
            } else {
                Future<CpuResult> future = app.cpuPool.submit(() -> app.executeCpu(iterations));
                try {
                    res = future.get();
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    writeJson(exchange, 500, "{\"error\":\"interrupted\"}");
                    return;
                } catch (ExecutionException ee) {
                    writeJson(exchange, 500, "{\"error\":\"cpu job failed\"}");
                    return;
                }
            }

            String out = String.format(
                    Locale.ROOT,
                    "{\"ok\":true,\"mode\":\"%s\",\"iterations\":%d,\"digest\":%d,\"durationMs\":%.4f}",
                    jsonEscape(app.workerMode),
                    iterations,
                    res.digest(),
                    res.durationMs());
            writeJson(exchange, 200, out);
        });

        server.createContext("/jobs/io", exchange -> {
            if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
                writeJson(exchange, 405, "{\"error\":\"method not allowed\"}");
                return;
            }
            String reqBody = readBody(exchange);
            if (!reqBody.isEmpty() && (!reqBody.startsWith("{") || !reqBody.endsWith("}"))) {
                writeJson(exchange, 400, "{\"error\":\"invalid json\"}");
                return;
            }
            long delayMs = extractLong(reqBody, DELAY_PATTERN, DEFAULT_DELAY_MS);

            app.activeWorkers.incrementAndGet();
            long started = System.nanoTime();
            try {
                if (delayMs > 0) {
                    Thread.sleep(delayMs);
                }
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                writeJson(exchange, 500, "{\"error\":\"interrupted\"}");
                return;
            } finally {
                app.activeWorkers.decrementAndGet();
            }
            double elapsedMs = (System.nanoTime() - started) / 1_000_000.0;
            app.ioCompleted.incrementAndGet();

            String out = String.format(
                    Locale.ROOT,
                    "{\"ok\":true,\"delayMs\":%d,\"durationMs\":%.4f}",
                    delayMs,
                    elapsedMs);
            writeJson(exchange, 200, out);
        });

        CountDownLatch shutdownLatch = new CountDownLatch(1);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            if (app.cpuPool != null) {
                app.cpuPool.shutdown();
            }
            shutdownLatch.countDown();
        }));

        server.start();
        shutdownLatch.await();
    }
}
