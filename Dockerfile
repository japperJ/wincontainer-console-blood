# syntax=docker/dockerfile:1

FROM ubuntu:24.04 AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates clang curl git lld tar \
    && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/blood \
    && curl -fsSL "https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz" -o /tmp/blood.tgz \
    && tar -xzf /tmp/blood.tgz -C /opt/blood \
    && rm /tmp/blood.tgz
ENV BLOOD_STD_STORE=/opt/blood/std-store
WORKDIR /src
COPY . .
RUN /opt/blood/blood pkg fetch \
    && /opt/blood/blood build wincontainer_console.main --target linux-x64 -o /out/wincontainer-console

FROM ubuntu:24.04
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out/wincontainer-console /app/wincontainer-console
COPY web /app/web
ENV WINCONTAINER_CONSOLE_WEB=/app/web
ENV PORT=8080
EXPOSE 8080
CMD ["/app/wincontainer-console"]
