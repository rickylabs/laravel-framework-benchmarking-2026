import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, Repository } from "typeorm";
import { resolveDbEngine } from "./db-config";
import { Chirp, type ChirpAttributes } from "./entities/chirp.entity";

export interface S9ChirpDto {
  id: number;
  text: string;
  author_id: number;
  attributes: ChirpAttributes;
  counter: number;
  created_at: string;
  author: {
    id: number;
    username: string;
  };
}

const CATEGORIES = ["tech", "news", "ops", "bench"] as const;

function toIsoTimestamp(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
    return value;
  }
  return new Date(0).toISOString();
}

function parseAttributes(raw: ChirpAttributes | string): ChirpAttributes {
  if (typeof raw === "string") {
    return JSON.parse(raw) as ChirpAttributes;
  }
  return raw;
}

function mapChirp(row: Chirp): S9ChirpDto {
  const authorId = Number(row.authorId);
  return {
    id: Number(row.id),
    text: row.text,
    author_id: authorId,
    attributes: parseAttributes(row.attributes),
    counter: Number(row.counter),
    created_at: toIsoTimestamp(row.createdAt),
    author: {
      id: Number(row.author?.id ?? authorId),
      username: row.author?.username ?? `author${authorId}`,
    },
  };
}

@Injectable()
export class S9Service {
  private readonly engine = resolveDbEngine();

  constructor(
    @InjectRepository(Chirp)
    private readonly chirpRepo: Repository<Chirp>,
    private readonly dataSource: DataSource,
  ) {}

  async getByPk(idRaw: string): Promise<S9ChirpDto> {
    const id = Number(idRaw);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new NotFoundException({ code: "NOT_FOUND", message: "Chirp not found." });
    }

    const row = await this.chirpRepo.findOne({
      where: { id },
      relations: { author: true },
    });
    if (!row) {
      throw new NotFoundException({ code: "NOT_FOUND", message: "Chirp not found." });
    }
    return mapChirp(row);
  }

  async getPage(pageRaw: string | undefined): Promise<{
    items: S9ChirpDto[];
    count: number;
    page: number;
  }> {
    const page = pageRaw === undefined ? 1 : Number(pageRaw);
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new BadRequestException({ code: "BAD_REQUEST", message: "Invalid page." });
    }

    const pageSize = 50;
    const offset = (page - 1) * pageSize;
    const [rows, count] = await this.chirpRepo
      .createQueryBuilder("c")
      .innerJoinAndSelect("c.author", "a")
      .orderBy("c.id", "DESC")
      .skip(offset)
      .take(pageSize)
      .getManyAndCount();

    return {
      items: rows.map(mapChirp),
      count: Number(count),
      page,
    };
  }

  async bulkInsert(countRaw: unknown): Promise<{ inserted: number }> {
    const n = countRaw === undefined ? 100 : Number(countRaw);
    const count = Number.isSafeInteger(n) && n >= 1 && n <= 10_000 ? n : 100;
    const now = new Date();

    const rows = Array.from({ length: count }, (_, idx) => {
      const n1 = idx + 1;
      return {
        text: `Bulk chirp ${n1}`,
        authorId: 1 + (idx % 10),
        attributes: {
          category: CATEGORIES[idx % CATEGORIES.length],
          priority: 1 + (idx % 5),
          verified: n1 % 2 === 0,
          region: n1 % 3 === 0 ? "eu" : "us",
        },
        counter: 0,
        createdAt: now,
      };
    });

    await this.dataSource.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .insert()
        .into(Chirp)
        .values(rows)
        .updateEntity(false)
        .execute();
    });

    return { inserted: count };
  }

  async queryJsonb(
    categoryRaw: string | undefined,
    minPriorityRaw: string | undefined,
  ): Promise<{ items: S9ChirpDto[]; count: number }> {
    const category = categoryRaw && categoryRaw.trim().length > 0 ? categoryRaw.trim() : "tech";
    const minP = minPriorityRaw === undefined ? 1 : Number(minPriorityRaw);
    const minPriority = Number.isSafeInteger(minP) ? minP : 1;

    const qb = this.chirpRepo
      .createQueryBuilder("c")
      .innerJoinAndSelect("c.author", "a");

    if (this.engine === "postgres") {
      qb.where("c.attributes @> :catJson::jsonb", {
        catJson: JSON.stringify({ category }),
      }).andWhere("(c.attributes ->> 'priority')::int >= :minPriority", {
        minPriority,
      });
    } else {
      qb.where("JSON_UNQUOTE(JSON_EXTRACT(c.attributes, '$.category')) = :category", {
        category,
      }).andWhere(
        "CAST(JSON_EXTRACT(c.attributes, '$.priority') AS SIGNED) >= :minPriority",
        { minPriority },
      );
    }

    const rows = await qb.orderBy("c.id", "DESC").limit(25).getMany();
    const items = rows.map(mapChirp);
    return { items, count: items.length };
  }

  async incrementWithLock(idRaw: string): Promise<{ id: number; counter: number }> {
    const id = Number(idRaw);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new NotFoundException({ code: "NOT_FOUND", message: "Chirp not found." });
    }

    return await this.dataSource.transaction(async (manager) => {
      const row = await manager
        .createQueryBuilder(Chirp, "c")
        .setLock("pessimistic_write")
        .where("c.id = :id", { id })
        .getOne();

      if (!row) {
        throw new NotFoundException({ code: "NOT_FOUND", message: "Chirp not found." });
      }

      const nextCounter = Number(row.counter) + 1;
      await manager.update(Chirp, { id: row.id }, { counter: nextCounter });
      return { id: Number(row.id), counter: nextCounter };
    });
  }
}
