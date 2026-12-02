FROM mirror.gcr.io/library/ruby:4.0.9-slim-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential libyaml-dev pkg-config \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY Gemfile ./
RUN bundle install

COPY . ./

ENV RAILS_ENV=production \
    RACK_ENV=production \
    WEB_CONCURRENCY=0 \
    RAILS_MAX_THREADS=32 \
    PORT=8000 \
    DEFER_DELAY_MS=150

RUN head -c 64 /dev/urandom | od -An -tx1 | tr -d ' \n' > /app/.secret_key_base \
  && printf '#!/bin/sh\nset -eu\nif [ -z "${SECRET_KEY_BASE:-}" ] && [ -f /app/.secret_key_base ]; then\n  SECRET_KEY_BASE="$(cat /app/.secret_key_base)"\n  export SECRET_KEY_BASE\nfi\nif [ "$#" -eq 0 ] || [ "$1" = "serve" ]; then\n  exec bundle exec puma -C config/puma.rb\nfi\nexec "$@"\n' > /usr/local/bin/entrypoint.sh \
  && chmod +x /usr/local/bin/entrypoint.sh

EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["serve"]
