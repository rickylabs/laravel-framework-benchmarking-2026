using System.ComponentModel.DataAnnotations;
using System.ComponentModel.DataAnnotations.Schema;

namespace ChirperApi.Models;

[Table("authors")]
public sealed class Author
{
  [Key]
  [Column("id")]
  public int Id { get; set; }

  [Required]
  [MaxLength(255)]
  [Column("username")]
  public string Username { get; set; } = string.Empty;

  [Column("created_at")]
  public DateTime CreatedAt { get; set; }

  [Column("updated_at")]
  public DateTime UpdatedAt { get; set; }
}
