class ChirpsController < ApplicationController
  def up
    render json: { ok: true }
  end

  def index
    response.headers["Cache-Control"] = "no-cache"
    @chirps = ChirperStore::CHIRPS
  end

  def show
    response.headers["Cache-Control"] = "no-cache"
    id = params[:id].to_i
    @chirp = id.positive? ? ChirperStore::CHIRPS_BY_ID[id] : nil
    if @chirp.nil?
      render html: "<main><h1>Chirp not found</h1></main>".html_safe, status: :not_found
    end
  end

  def publish
    body = request.raw_post.to_s
    parsed = body.empty? ? {} : JSON.parse(body)
    text = parsed["text"].to_s
    author = parsed["author"]&.to_s
    seq = StreamHub.publish(text: text, author: author)
    render json: { ok: true, seq: seq }
  rescue JSON::ParserError => e
    render json: { code: "VALIDATION_ERROR", message: e.message }, status: :bad_request
  end
end
