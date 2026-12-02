package com.chirper.dto;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.time.Instant;
import java.util.List;

public final class ChirpDtos {
  private ChirpDtos() {}

  public record AuthorDto(
      long id,
      String username,
      @JsonProperty("created_at") Instant createdAt,
      @JsonProperty("updated_at") Instant updatedAt
  ) {}

  public record ChirpDto(
      long id,
      String text,
      @JsonProperty("author_id") long authorId,
      @JsonProperty("created_at") Instant createdAt,
      @JsonProperty("updated_at") Instant updatedAt,
      AuthorDto author
  ) {}

  public record ChirpPageDto(
      long count,
      String next,
      String previous,
      List<ChirpDto> results
  ) {}

  public record ErrorDto(String detail) {}
}
