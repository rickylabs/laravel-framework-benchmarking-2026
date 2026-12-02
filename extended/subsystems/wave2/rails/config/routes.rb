Rails.application.routes.draw do
  get "/up", to: "chirps#up"
  root to: "chirps#index"
  get "/chirps/:id", to: "chirps#show"
  post "/publish", to: "chirps#publish"

  get "/stream", to: "stream#deferred"
  get "/events", to: "stream#events"
end
