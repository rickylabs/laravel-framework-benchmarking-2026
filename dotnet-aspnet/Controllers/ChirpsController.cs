using ChirperApi.Data;
using ChirperApi.Dtos;
using ChirperApi.Models;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace ChirperApi.Controllers;

[ApiController]
public sealed class ChirpsController(ChirperDbContext db) : ControllerBase
{
  private const int PageSize = 50;
  private const int MaxPage = int.MaxValue / PageSize;

  [HttpGet("/up")]
  public ContentResult Health() => Content("ok", "text/plain");

  [HttpGet("/api/v1/chirps")]
  public async Task<IActionResult> List([FromQuery(Name = "page")] string? rawPage, CancellationToken ct)
  {
    int page = 1;
    if (!string.IsNullOrWhiteSpace(rawPage))
    {
      if (!int.TryParse(rawPage.Trim(), out page) || page < 1 || page - 1 > MaxPage)
      {
        return BadRequest(new ErrorDto("Page must be a positive integer within range."));
      }
    }

    long count = await db.Chirps.AsNoTracking().LongCountAsync(ct);
    long lastPage = count == 0 ? 1L : (count - 1L) / PageSize + 1L;
    if (page > lastPage)
    {
      return NotFound(new ErrorDto("Invalid page."));
    }

    List<Chirp> rows = await db.Chirps
      .AsNoTracking()
      .Include(c => c.Author)
      .OrderByDescending(c => c.Id)
      .Skip((page - 1) * PageSize)
      .Take(PageSize)
      .ToListAsync(ct);

    var results = new List<ChirpDto>(rows.Count);
    foreach (Chirp chirp in rows)
    {
      results.Add(ToDto(chirp));
    }

    string? next = page < lastPage ? $"/api/v1/chirps?page={page + 1}" : null;
    string? previous = page > 1 ? $"/api/v1/chirps?page={page - 1}" : null;

    return Ok(new ChirpPageDto(count, next, previous, results));
  }

  [HttpGet("/api/v1/chirps/{rawId}")]
  public async Task<IActionResult> Show([FromRoute] string rawId, CancellationToken ct)
  {
    if (!int.TryParse(rawId, out int id) || id <= 0)
    {
      return NotFound(new ErrorDto("Not found."));
    }

    Chirp? chirp = await db.Chirps
      .AsNoTracking()
      .Include(c => c.Author)
      .FirstOrDefaultAsync(c => c.Id == id, ct);

    if (chirp is null)
    {
      return NotFound(new ErrorDto("Not found."));
    }

    return Ok(ToDto(chirp));
  }

  private static ChirpDto ToDto(Chirp chirp) =>
    new(
      chirp.Id,
      chirp.Text,
      chirp.AuthorId,
      DateTime.SpecifyKind(chirp.CreatedAt, DateTimeKind.Utc),
      DateTime.SpecifyKind(chirp.UpdatedAt, DateTimeKind.Utc),
      new AuthorDto(
        chirp.Author.Id,
        chirp.Author.Username,
        DateTime.SpecifyKind(chirp.Author.CreatedAt, DateTimeKind.Utc),
        DateTime.SpecifyKind(chirp.Author.UpdatedAt, DateTimeKind.Utc)));
}
