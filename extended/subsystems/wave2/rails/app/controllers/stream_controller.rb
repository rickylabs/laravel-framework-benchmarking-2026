require "json"

class StreamController < ApplicationController
  include ActionController::Live

  def deferred
    raw_delay = params[:delayMs].presence || ENV.fetch("DEFER_DELAY_MS", "150")
    delay_ms = raw_delay.to_i.clamp(0, 10_000)

    response.headers["Content-Type"] = "text/html; charset=utf-8"
    response.headers["Cache-Control"] = "no-cache"
    response.headers["X-Accel-Buffering"] = "no"

    shell = <<~HTML
      <!doctype html>
      <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="description" content="Rails deferred streaming HTML response">
        <title>Deferred Stream — Rails 8</title>
        <link rel="stylesheet" href="/assets/app.css">
      </head>
      <body>
        <main class="container">
          <section data-testid="stream-shell" class="panel">
            <h1>Deferred Activity Stream</h1>
            <p>Initial shell flushed immediately before async work.</p>
          </section>
    HTML
    response.stream.write(shell)
    sleep(delay_ms / 1000.0) if delay_ms.positive?

    deferred = <<~HTML
          <section data-testid="deferred-activity" class="panel">
            <h2>Recent Activity</h2>
            <p>Resolved after #{delay_ms} ms deferred render.</p>
          </section>
        </main>
      </body>
      </html>
    HTML
    response.stream.write(deferred)
  rescue IOError, ActionController::Live::ClientDisconnected
    nil
  ensure
    response.stream.close
  end

  def events
    response.headers["Content-Type"] = "text/event-stream"
    response.headers["Cache-Control"] = "no-cache"
    response.headers["X-Accel-Buffering"] = "no"

    response.stream.write(": connected\n\n")
    queue = StreamHub.subscribe

    loop do
      ev = queue.pop(timeout: 15)
      if ev.nil?
        response.stream.write(": keepalive\n\n")
      else
        payload = JSON.generate(ev)
        response.stream.write("id: #{ev[:seq]}\ndata: #{payload}\n\n")
      end
    end
  rescue IOError, Errno::EPIPE, ActionController::Live::ClientDisconnected
    nil
  ensure
    StreamHub.unsubscribe(queue) if queue
    response.stream.close
  end
end
