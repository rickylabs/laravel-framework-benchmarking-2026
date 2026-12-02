package com.chirper.controller;

import com.chirper.dto.ChirpDtos.ErrorDto;
import com.chirper.service.ChirpService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ChirpController {
  private static final int MAX_PAGE = Integer.MAX_VALUE / ChirpService.PAGE_SIZE;

  private final ChirpService chirpService;

  public ChirpController(ChirpService chirpService) {
    this.chirpService = chirpService;
  }

  @GetMapping("/up")
  public ResponseEntity<String> health() {
    return ResponseEntity.ok("ok");
  }

  @GetMapping("/api/v1/chirps")
  public ResponseEntity<?> list(@RequestParam(name = "page", required = false) String rawPage) {
    int page = 1;
    if (rawPage != null && !rawPage.isBlank()) {
      try {
        page = Integer.parseInt(rawPage.trim());
      } catch (NumberFormatException ignored) {
        return ResponseEntity.badRequest().body(new ErrorDto("Page must be a positive integer."));
      }
      if (page < 1 || page - 1 > MAX_PAGE) {
        return ResponseEntity.badRequest()
            .body(new ErrorDto("Page must be a positive integer within range."));
      }
    }

    return chirpService
        .getFeedPage(page)
        .<ResponseEntity<?>>map(ResponseEntity::ok)
        .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body(new ErrorDto("Invalid page.")));
  }

  @GetMapping("/api/v1/chirps/{id}")
  public ResponseEntity<?> show(@PathVariable("id") String rawId) {
    long id;
    try {
      id = Long.parseLong(rawId);
    } catch (NumberFormatException ignored) {
      return ResponseEntity.status(HttpStatus.NOT_FOUND).body(new ErrorDto("Not found."));
    }
    if (id <= 0) {
      return ResponseEntity.status(HttpStatus.NOT_FOUND).body(new ErrorDto("Not found."));
    }

    return chirpService
        .getChirpById(id)
        .<ResponseEntity<?>>map(ResponseEntity::ok)
        .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body(new ErrorDto("Not found.")));
  }
}
