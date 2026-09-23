# Builds this app into an image that serves it on port 8010.
#
# Configuration comes from the environment at run time, never from the image:
# `.dockerignore` keeps `.env` out, so a value you forget to set fails the boot
# instead of silently falling back to a development default.
#
# Apply migrations as a release step, not on boot:
#   docker run --rm -e DATABASE_URL=… <image> deno task db:migrate
FROM denoland/deno:2.9.7

WORKDIR /app
COPY . .

RUN deno install && deno task build

EXPOSE 8010
ENV DENO_SERVE_ADDRESS=tcp:0.0.0.0:8010
CMD ["deno", "task", "serve"]
