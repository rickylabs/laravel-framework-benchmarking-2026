FROM mcr.microsoft.com/dotnet/sdk:9.0 AS builder

WORKDIR /src
COPY DotnetBlazor.csproj .
RUN dotnet restore DotnetBlazor.csproj

COPY . .
RUN dotnet publish DotnetBlazor.csproj -c Release -o /app/publish --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:9.0

WORKDIR /app
COPY --from=builder /app/publish .

ENV PORT=8000 \
    LOG_LEVEL=warning \
    DEFER_DELAY_MS=150 \
    ASPNETCORE_ENVIRONMENT=Production

EXPOSE 8000
ENTRYPOINT ["dotnet", "/app/DotnetBlazor.dll"]
