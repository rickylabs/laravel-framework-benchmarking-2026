FROM mcr.microsoft.com/dotnet/sdk:9.0 AS builder

WORKDIR /src
COPY ChirperApi.csproj .
RUN dotnet restore ChirperApi.csproj

COPY . .
RUN dotnet publish ChirperApi.csproj -c Release -o /app/publish --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:9.0

WORKDIR /app
COPY --from=builder /app/publish .

ENV PORT=8000 \
    LOG_LEVEL=warning \
    DB_MAX_CONNECTIONS=20

EXPOSE 8000
ENTRYPOINT ["dotnet", "/app/ChirperApi.dll"]
