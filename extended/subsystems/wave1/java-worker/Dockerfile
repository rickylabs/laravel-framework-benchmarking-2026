FROM maven:3.9-eclipse-temurin-21 AS builder

WORKDIR /build
COPY src ./src
RUN mkdir -p /build/out && \
    javac --release 21 -d /build/out src/com/chirper/worker/Main.java && \
    jar --create --file /build/java-worker.jar --main-class com.chirper.worker.Main -C /build/out .

FROM eclipse-temurin:21-jre

WORKDIR /app
COPY --from=builder /build/java-worker.jar /app/java-worker.jar

ENV PORT=8000 \
    WORKER_MODE=native-pool \
    WORKER_POOL_SIZE=4

EXPOSE 8000
ENTRYPOINT ["java", "-XX:+UseZGC", "-jar", "/app/java-worker.jar"]
