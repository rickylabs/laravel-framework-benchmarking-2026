package com.chirper.service;

import com.chirper.dto.ChirpDtos.AuthorDto;
import com.chirper.dto.ChirpDtos.ChirpDto;
import com.chirper.dto.ChirpDtos.ChirpPageDto;
import com.chirper.model.Author;
import com.chirper.model.Chirp;
import com.chirper.repository.ChirpRepository;
import java.util.List;
import java.util.Optional;
import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ChirpService {
  public static final int PAGE_SIZE = 50;

  private final ChirpRepository chirpRepository;

  public ChirpService(ChirpRepository chirpRepository) {
    this.chirpRepository = chirpRepository;
  }

  @Transactional(readOnly = true)
  public Optional<ChirpPageDto> getFeedPage(int page) {
    long totalCount = chirpRepository.count();
    long lastPage = totalCount == 0 ? 1L : (totalCount - 1L) / PAGE_SIZE + 1L;
    if (page > lastPage) {
      return Optional.empty();
    }

    List<ChirpDto> results = chirpRepository
        .findFeedWithAuthor(PageRequest.of(page - 1, PAGE_SIZE))
        .stream()
        .map(ChirpService::toChirpDto)
        .toList();

    String next = page < lastPage ? "/api/v1/chirps?page=" + (page + 1) : null;
    String previous = page > 1 ? "/api/v1/chirps?page=" + (page - 1) : null;
    return Optional.of(new ChirpPageDto(totalCount, next, previous, results));
  }

  @Transactional(readOnly = true)
  public Optional<ChirpDto> getChirpById(long id) {
    return chirpRepository.findByIdWithAuthor(id).map(ChirpService::toChirpDto);
  }

  private static ChirpDto toChirpDto(Chirp chirp) {
    Author author = chirp.getAuthor();
    return new ChirpDto(
        chirp.getId(),
        chirp.getText(),
        chirp.getAuthorId(),
        chirp.getCreatedAt(),
        chirp.getUpdatedAt(),
        new AuthorDto(
            author.getId(),
            author.getUsername(),
            author.getCreatedAt(),
            author.getUpdatedAt()));
  }
}
