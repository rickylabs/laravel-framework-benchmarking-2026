Rails.application.configure do
  config.enable_reloading = false
  config.eager_load = true
  config.consider_all_requests_local = false

  config.public_file_server.enabled = true
  config.public_file_server.headers = { "cache-control" => "public, max-age=3600" }

  config.assume_ssl = false
  config.force_ssl = false

  config.logger = ActiveSupport::TaggedLogging.new(
    ActiveSupport::Logger.new($stderr)
  )
  config.log_level = ENV.fetch("RAILS_LOG_LEVEL", "warn")
  config.silence_healthcheck_path = "/up"
end
