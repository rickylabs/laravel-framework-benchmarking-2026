using System.Text.Json.Serialization;

namespace ChirperApi.Dtos;

public sealed record AuthorDto(
  [property: JsonPropertyName("id")] int Id,
  [property: JsonPropertyName("username")] string Username,
  [property: JsonPropertyName("created_at")] DateTime CreatedAt,
  [property: JsonPropertyName("updated_at")] DateTime UpdatedAt
);

public sealed record ChirpDto(
  [property: JsonPropertyName("id")] int Id,
  [property: JsonPropertyName("text")] string Text,
  [property: JsonPropertyName("author_id")] int AuthorId,
  [property: JsonPropertyName("created_at")] DateTime CreatedAt,
  [property: JsonPropertyName("updated_at")] DateTime UpdatedAt,
  [property: JsonPropertyName("author")] AuthorDto Author
);

public sealed record ChirpPageDto(
  [property: JsonPropertyName("count")] long Count,
  [property: JsonPropertyName("next")] string? Next,
  [property: JsonPropertyName("previous")] string? Previous,
  [property: JsonPropertyName("results")] IReadOnlyList<ChirpDto> Results
);

public sealed record ErrorDto(
  [property: JsonPropertyName("detail")] string Detail
);
