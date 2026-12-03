export interface ProbeType {
  id: number;
  name: string;
}

enum Role {
  Reader = "reader",
  Admin = "admin",
}

export function runTsCheck(item: ProbeType): string {
  return `${item.id}:${item.name}:${Role.Reader}`;
}

if (import.meta.main) {
  console.log(JSON.stringify({ ok: true, out: runTsCheck({ id: 7, name: "ant" }) }));
}
