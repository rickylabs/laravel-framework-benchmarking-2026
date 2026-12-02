import { authHandler } from "encore.dev/auth";
import { APIError, Gateway, type Header } from "encore.dev/api";
import { authenticateBearer, HttpError, type Role } from "../shared/auth.js";
import { isTokenRevoked } from "./db.js";

export interface AuthParams {
  authorization?: Header<"Authorization">;
}

export interface GatewayAuthData {
  userID: string;
  role: Role;
  tokenHash: string;
}

export const auth = authHandler<AuthParams, GatewayAuthData>(
  async (params) => {
    try {
      return await authenticateBearer(params.authorization, isTokenRevoked);
    } catch (err) {
      if (err instanceof HttpError) {
        throw APIError.unauthenticated(err.message);
      }
      throw APIError.unauthenticated("Unauthorized");
    }
  },
);

export const gateway = new Gateway({ authHandler: auth });
