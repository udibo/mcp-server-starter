# Builds this app into an image that serves it on port 8010, as the
# unprivileged `deno` user the base image provides.
#
# Configuration comes from the environment at run time, never from the image:
# `.dockerignore` keeps `.env` and `.env.local` out, and `serve:prod` reads no
# env file, so a value you forget to set fails the boot instead of silently
# falling back to a development default.
#
# Apply migrations as a release step, not on boot:
#   docker run --rm -e DATABASE_URL=… <image> deno task db:migrate
FROM denoland/deno:2.9.7

WORKDIR /app
RUN chown deno:deno /app
USER deno
COPY --chown=deno:deno . .

RUN deno install && deno task build

EXPOSE 8010
ENV DENO_SERVE_ADDRESS=tcp:0.0.0.0:8010 OTEL_SERVICE_NAME=mcp-server
# The base image has no curl; Deno itself makes the probe request.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["deno", "eval", "const r = await fetch('http://127.0.0.1:8010/healthz'); Deno.exit(r.ok ? 0 : 1);"]
CMD ["deno", "task", "serve:prod"]
