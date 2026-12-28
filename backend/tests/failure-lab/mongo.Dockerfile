# Keep only the server. CI uses the project's driver for replica set setup.
FROM mongo:9.0@sha256:798193aa1672bb8afd04afd2d1cca5db88e9f2f4a269215e984fbb9ecebcdee5 AS upstream
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends libcurl4t64 libssl3t64 liblzma5 libstdc++6 \
    && rm -rf /var/lib/apt/lists/* && mkdir -p /data/db /data/configdb && chown -R 1000:1000 /data
COPY --from=upstream /usr/bin/mongod /usr/bin/mongod
USER 1000:1000
RUN mongod --version
CMD ["mongod", "--bind_ip", "127.0.0.1"]
