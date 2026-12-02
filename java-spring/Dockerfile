FROM maven:3.9-eclipse-temurin-21 AS builder

WORKDIR /build
COPY pom.xml .
RUN mvn -B -q dependency:go-offline

COPY src ./src
RUN mvn -B -q package -DskipTests

FROM eclipse-temurin:21-jre

WORKDIR /app
COPY --from=builder /build/target/chirper-java-spring.jar /app/app.jar

ENV PORT=8000 \
    LOG_LEVEL=warning \
    DB_MAX_CONNECTIONS=20

EXPOSE 8000
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
