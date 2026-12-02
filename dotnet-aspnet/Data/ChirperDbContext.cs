using ChirperApi.Models;
using Microsoft.EntityFrameworkCore;

namespace ChirperApi.Data;

public sealed class ChirperDbContext(DbContextOptions<ChirperDbContext> options) : DbContext(options)
{
  public DbSet<Author> Authors => Set<Author>();
  public DbSet<Chirp> Chirps => Set<Chirp>();
}
