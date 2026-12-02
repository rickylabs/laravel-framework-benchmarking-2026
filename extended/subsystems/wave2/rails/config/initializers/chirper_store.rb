require "set"

module ChirperStore
  CHIRPS = (1..50).map do |id|
    {
      id: id,
      text: "Chirp #{id}",
      author: "author#{1 + ((id - 1) % 10)}"
    }.freeze
  end.freeze

  CHIRPS_BY_ID = CHIRPS.each_with_object({}) { |c, acc| acc[c[:id]] = c }.freeze
end

module StreamHub
  @mutex = Mutex.new
  @seq = 0
  @subscribers = Set.new

  def self.subscribe
    q = Queue.new
    @mutex.synchronize { @subscribers.add(q) }
    q
  end

  def self.unsubscribe(q)
    @mutex.synchronize { @subscribers.delete(q) }
  end

  def self.publish(text:, author: nil)
    event = nil
    subs = nil
    @mutex.synchronize do
      @seq += 1
      event = { seq: @seq, text: text.to_s, author: author || "system" }
      subs = @subscribers.to_a
    end
    subs.each { |q| q << event }
    event[:seq]
  end
end
