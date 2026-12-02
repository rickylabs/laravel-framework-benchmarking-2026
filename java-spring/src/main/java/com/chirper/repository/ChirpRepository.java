package com.chirper.repository;

import com.chirper.model.Chirp;
import java.util.List;
import java.util.Optional;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface ChirpRepository extends JpaRepository<Chirp, Long> {
  @Query("SELECT c FROM Chirp c JOIN FETCH c.author ORDER BY c.id DESC")
  List<Chirp> findFeedWithAuthor(Pageable pageable);

  @Query("SELECT c FROM Chirp c JOIN FETCH c.author WHERE c.id = :id")
  Optional<Chirp> findByIdWithAuthor(@Param("id") Long id);
}
