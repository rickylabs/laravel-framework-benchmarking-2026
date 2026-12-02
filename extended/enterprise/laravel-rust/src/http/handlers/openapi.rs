use laravel::axum::http::StatusCode;
use laravel::http::{IntoResponse, Json};
use serde_json::{Value, json};

pub fn openapi_document() -> Value {
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "Enterprise Chirper API (Laravel for Rust)",
            "version": "1.0.0",
            "description": "Phase E PostgreSQL 18 + Redis Enterprise Chirper API powered by Laravel for Rust 0.1.4"
        },
        "servers": [
            { "url": "/" }
        ],
        "components": {
            "securitySchemes": {
                "BearerAuth": {
                    "type": "http",
                    "scheme": "bearer"
                }
            },
            "schemas": {
                "AuthorDTO": {
                    "type": "object",
                    "required": ["id", "username"],
                    "properties": {
                        "id": { "type": "integer", "format": "int64" },
                        "username": { "type": "string" }
                    }
                },
                "ChirpDTO": {
                    "type": "object",
                    "required": ["id", "text", "author_id", "created_at", "updated_at", "author"],
                    "properties": {
                        "id": { "type": "integer", "format": "int64" },
                        "text": { "type": "string" },
                        "author_id": { "type": "integer", "format": "int64" },
                        "created_at": { "type": "string", "format": "date-time" },
                        "updated_at": { "type": "string", "format": "date-time" },
                        "tags": { "type": ["string", "null"] },
                        "author": { "$ref": "#/components/schemas/AuthorDTO" }
                    }
                },
                "ChirpListResponse": {
                    "type": "object",
                    "required": ["items", "count", "page", "per_page", "next", "previous"],
                    "properties": {
                        "items": {
                            "type": "array",
                            "items": { "$ref": "#/components/schemas/ChirpDTO" }
                        },
                        "count": { "type": "integer", "format": "int64" },
                        "page": { "type": "integer", "format": "int64" },
                        "per_page": { "type": "integer", "format": "int64" },
                        "next": { "type": ["string", "null"] },
                        "previous": { "type": ["string", "null"] }
                    }
                },
                "FeedResponse": {
                    "type": "object",
                    "required": ["items", "count", "page", "next", "previous", "source"],
                    "properties": {
                        "items": {
                            "type": "array",
                            "items": { "$ref": "#/components/schemas/ChirpDTO" }
                        },
                        "count": { "type": "integer", "format": "int64" },
                        "page": { "type": "integer", "format": "int64" },
                        "next": { "type": ["string", "null"] },
                        "previous": { "type": ["string", "null"] },
                        "source": { "type": "string", "enum": ["bff"] }
                    }
                },
                "CreateChirpRequest": {
                    "type": "object",
                    "required": ["text"],
                    "properties": {
                        "text": { "type": "string", "minLength": 1, "maxLength": 280 },
                        "authorId": { "type": "integer", "format": "int64" },
                        "poisonJob": { "type": "boolean" },
                        "tags": { "type": ["string", "null"] }
                    }
                },
                "UpdateChirpRequest": {
                    "type": "object",
                    "required": ["text"],
                    "properties": {
                        "text": { "type": "string", "minLength": 1, "maxLength": 280 }
                    }
                },
                "WorkflowPublishRequest": {
                    "type": "object",
                    "required": ["text"],
                    "properties": {
                        "text": { "type": "string", "minLength": 1, "maxLength": 280 },
                        "authorId": { "type": "integer", "format": "int64" },
                        "failAtStep": { "type": ["string", "null"], "enum": ["index", "notify", null] }
                    }
                },
                "WorkflowRunResponse": {
                    "type": "object",
                    "required": ["id", "chirp_id", "state", "steps"],
                    "properties": {
                        "id": { "type": "string" },
                        "chirp_id": { "type": "integer", "format": "int64" },
                        "state": { "type": "string", "enum": ["completed", "compensated"] },
                        "steps": { "type": "array", "items": { "type": "string" } }
                    }
                },
                "AuditResponse": {
                    "type": "object",
                    "required": ["chirp_id", "status", "trace_id", "attempts"],
                    "properties": {
                        "chirp_id": { "type": "integer", "format": "int64" },
                        "status": { "type": "string" },
                        "trace_id": { "type": "string" },
                        "attempts": { "type": "integer", "format": "int32" }
                    }
                },
                "DlqItem": {
                    "type": "object",
                    "required": ["id", "chirp_id", "attempts", "last_error", "payload"],
                    "properties": {
                        "id": { "type": "integer", "format": "int64" },
                        "chirp_id": { "type": "integer", "format": "int64" },
                        "attempts": { "type": "integer", "format": "int32" },
                        "last_error": { "type": "string" },
                        "payload": { "type": "object" }
                    }
                },
                "DlqResponse": {
                    "type": "object",
                    "required": ["items"],
                    "properties": {
                        "items": {
                            "type": "array",
                            "items": { "$ref": "#/components/schemas/DlqItem" }
                        }
                    }
                },
                "RevokeTokenRequest": {
                    "type": "object",
                    "required": ["token"],
                    "properties": {
                        "token": { "type": "string", "minLength": 1 }
                    }
                },
                "RevokeTokenResponse": {
                    "type": "object",
                    "required": ["revoked"],
                    "properties": {
                        "revoked": { "type": "boolean" }
                    }
                },
                "ErrorEnvelope": {
                    "type": "object",
                    "required": ["code", "message"],
                    "properties": {
                        "code": {
                            "type": "string",
                            "enum": [
                                "UNAUTHORIZED",
                                "FORBIDDEN",
                                "VALIDATION_ERROR",
                                "IDEMPOTENCY_CONFLICT",
                                "RATE_LIMITED",
                                "NOT_FOUND",
                                "INTERNAL_ERROR"
                            ]
                        },
                        "message": { "type": "string" }
                    }
                },
                "HealthResponse": {
                    "type": "object",
                    "required": ["ok"],
                    "properties": {
                        "ok": { "type": "boolean" }
                    }
                }
            }
        },
        "paths": {
            "/up": {
                "get": {
                    "operationId": "healthUp",
                    "responses": {
                        "200": {
                            "description": "Healthy",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/HealthResponse" }
                                }
                            }
                        }
                    }
                }
            },
            "/api/v1/chirps": {
                "get": {
                    "operationId": "listChirps",
                    "parameters": [
                        { "name": "page", "in": "query", "schema": { "type": "integer", "default": 1 } }
                    ],
                    "responses": {
                        "200": {
                            "description": "Paginated chirps list",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/ChirpListResponse" }
                                }
                            }
                        }
                    }
                },
                "post": {
                    "operationId": "createChirp",
                    "security": [{ "BearerAuth": [] }],
                    "parameters": [
                        { "name": "Idempotency-Key", "in": "header", "required": false, "schema": { "type": "string" } }
                    ],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/CreateChirpRequest" }
                            }
                        }
                    },
                    "responses": {
                        "201": {
                            "description": "Created chirp",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/ChirpDTO" }
                                }
                            }
                        },
                        "200": {
                            "description": "Idempotent replay",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/ChirpDTO" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "403": { "description": "Forbidden", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "409": { "description": "Idempotency conflict", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "422": { "description": "Validation error", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "429": { "description": "Rate limited", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/chirps/{id}": {
                "get": {
                    "operationId": "getChirp",
                    "parameters": [
                        { "name": "id", "in": "path", "required": true, "schema": { "type": "integer", "format": "int64" } }
                    ],
                    "responses": {
                        "200": {
                            "description": "Chirp details",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/ChirpDTO" }
                                }
                            }
                        },
                        "404": { "description": "Not found", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                },
                "patch": {
                    "operationId": "updateChirp",
                    "security": [{ "BearerAuth": [] }],
                    "parameters": [
                        { "name": "id", "in": "path", "required": true, "schema": { "type": "integer", "format": "int64" } }
                    ],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/UpdateChirpRequest" }
                            }
                        }
                    },
                    "responses": {
                        "200": {
                            "description": "Updated chirp",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/ChirpDTO" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "403": { "description": "Forbidden", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "404": { "description": "Not found", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "422": { "description": "Validation error", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/feed": {
                "get": {
                    "operationId": "getFeed",
                    "parameters": [
                        { "name": "page", "in": "query", "schema": { "type": "integer", "default": 1 } }
                    ],
                    "responses": {
                        "200": {
                            "description": "BFF enriched feed",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/FeedResponse" }
                                }
                            }
                        }
                    }
                }
            },
            "/api/v1/feed/chirps": {
                "post": {
                    "operationId": "createFeedChirp",
                    "security": [{ "BearerAuth": [] }],
                    "parameters": [
                        { "name": "Idempotency-Key", "in": "header", "required": false, "schema": { "type": "string" } }
                    ],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/CreateChirpRequest" }
                            }
                        }
                    },
                    "responses": {
                        "201": {
                            "description": "Created chirp via BFF",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/ChirpDTO" }
                                }
                            }
                        },
                        "200": {
                            "description": "Idempotent replay via BFF",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/ChirpDTO" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "403": { "description": "Forbidden", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "409": { "description": "Idempotency conflict", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "422": { "description": "Validation error", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "429": { "description": "Rate limited", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/stream/chirps": {
                "get": {
                    "operationId": "streamChirps",
                    "security": [{ "BearerAuth": [] }],
                    "parameters": [
                        { "name": "after", "in": "query", "required": false, "schema": { "type": "integer", "format": "int64" } },
                        { "name": "Last-Event-ID", "in": "header", "required": false, "schema": { "type": "string" } }
                    ],
                    "responses": {
                        "200": {
                            "description": "SSE chirp stream",
                            "content": {
                                "text/event-stream": {
                                    "schema": { "type": "string" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/workflows/publish": {
                "post": {
                    "operationId": "publishWorkflow",
                    "security": [{ "BearerAuth": [] }],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/WorkflowPublishRequest" }
                            }
                        }
                    },
                    "responses": {
                        "201": {
                            "description": "Workflow completed",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/WorkflowRunResponse" }
                                }
                            }
                        },
                        "200": {
                            "description": "Workflow compensated",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/WorkflowRunResponse" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "403": { "description": "Forbidden", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "422": { "description": "Validation error", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/workflows/{runId}": {
                "get": {
                    "operationId": "getWorkflowRun",
                    "parameters": [
                        { "name": "runId", "in": "path", "required": true, "schema": { "type": "string" } }
                    ],
                    "responses": {
                        "200": {
                            "description": "Workflow status",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/WorkflowRunResponse" }
                                }
                            }
                        },
                        "404": { "description": "Not found", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/admin/audit/{chirpId}": {
                "get": {
                    "operationId": "getAdminAudit",
                    "security": [{ "BearerAuth": [] }],
                    "parameters": [
                        { "name": "chirpId", "in": "path", "required": true, "schema": { "type": "integer", "format": "int64" } }
                    ],
                    "responses": {
                        "200": {
                            "description": "Audit log record",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/AuditResponse" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "403": { "description": "Forbidden", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "404": { "description": "Not found", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/admin/dlq": {
                "get": {
                    "operationId": "listAdminDlq",
                    "security": [{ "BearerAuth": [] }],
                    "responses": {
                        "200": {
                            "description": "Dead-letter queue items",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/DlqResponse" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "403": { "description": "Forbidden", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            },
            "/api/v1/admin/tokens/revoke": {
                "post": {
                    "operationId": "revokeToken",
                    "security": [{ "BearerAuth": [] }],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/RevokeTokenRequest" }
                            }
                        }
                    },
                    "responses": {
                        "200": {
                            "description": "Token revoked",
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/RevokeTokenResponse" }
                                }
                            }
                        },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "403": { "description": "Forbidden", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } },
                        "422": { "description": "Validation error", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ErrorEnvelope" } } } }
                    }
                }
            }
        }
    })
}

pub async fn get_spec() -> impl IntoResponse {
    (StatusCode::OK, Json(openapi_document()))
}

#[cfg(test)]
mod tests {
    use super::openapi_document;

    #[test]
    fn openapi_document_contains_required_paths_and_schemas() {
        let doc = openapi_document();
        assert_eq!(doc["openapi"], "3.1.0");
        let paths = doc["paths"].as_object().expect("paths object");
        for required in [
            "/api/v1/chirps",
            "/api/v1/chirps/{id}",
            "/api/v1/feed",
            "/api/v1/feed/chirps",
            "/api/v1/workflows/publish",
            "/api/v1/admin/dlq",
        ] {
            assert!(paths.contains_key(required), "missing path {required}");
        }
        let schemas = doc["components"]["schemas"]
            .as_object()
            .expect("schemas object");
        assert!(schemas.contains_key("ChirpDTO"));
        assert!(schemas.contains_key("ErrorEnvelope"));
    }
}
