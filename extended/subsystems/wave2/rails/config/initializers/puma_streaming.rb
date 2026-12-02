# Disable Puma TCP_CORK so ActionController::Live chunks (/stream) and SSE events (/events)
# flush to clients immediately instead of waiting for Linux's 200ms TCP_CORK timeout.
if defined?(Puma::Server)
  Puma::Server.class_eval do
    def cork_socket(_socket); end
    def uncork_socket(_socket); end
  end
end
