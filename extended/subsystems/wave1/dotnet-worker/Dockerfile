FROM mcr.microsoft.com/dotnet/sdk:9.0 AS builder

WORKDIR /src
COPY DotnetWorker.csproj .
RUN dotnet restore DotnetWorker.csproj

COPY Program.cs .
RUN dotnet publish DotnetWorker.csproj -c Release -o /app/publish --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:9.0

WORKDIR /app
COPY --from=builder /app/publish .

ENV PORT=8000 \
    LOG_LEVEL=warning \
    WORKER_MODE=native-pool \
    WORKER_POOL_SIZE=4

EXPOSE 8000
ENTRYPOINT ["dotnet", "/app/DotnetWorker.dll"]
