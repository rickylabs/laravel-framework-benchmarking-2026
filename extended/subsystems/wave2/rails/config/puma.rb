thread_count = Integer(ENV.fetch("RAILS_MAX_THREADS", 32))
threads thread_count, thread_count

workers Integer(ENV.fetch("WEB_CONCURRENCY", 0))
bind "tcp://0.0.0.0:#{ENV.fetch("PORT", 8000)}"

force_shutdown_after 10
worker_shutdown_timeout 12
