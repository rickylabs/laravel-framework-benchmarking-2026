using System.ComponentModel.DataAnnotations;
using System.ComponentModel.DataAnnotations.Schema;

namespace ChirperApi.Models;

[Table("chirps")]
public sealed class Chirp
{
  [Key]
  [Column("id")]
  public int Id { get; set; }

  [Required]
  [MaxLength(255)]
  [Column("text")]
  public string Text { get; set; } = string.Empty;

  [Column("author_id")]
  public int AuthorId { get; set; }

  [ForeignKey(nameof(AuthorId))]
  public Author Author { get; set; } = null!;

  [Column("created_at")]
  public DateTime CreatedAt { get; set; }

  [Column("updated_at")]
  public DateTime UpdatedAt { get; set; }
}
