use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;

use crate::models::ApiErrorBody;
use crate::router::RouteValidationError;

#[derive(Debug)]
pub enum AppError {
    BadRequest { code: &'static str, message: String },
    Unauthorized { code: &'static str, message: String },
    Forbidden { code: &'static str, message: String },
    NotFound { code: &'static str, message: String },
    PayloadTooLarge { code: &'static str, message: String },
    Unprocessable { code: &'static str, message: String },
    TooManyRequests { code: &'static str, message: String },
    Internal,
}

impl AppError {
    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::BadRequest {
            code,
            message: message.into(),
        }
    }

    pub fn unauthorized(code: &'static str, message: impl Into<String>) -> Self {
        Self::Unauthorized {
            code,
            message: message.into(),
        }
    }

    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::Forbidden {
            code,
            message: message.into(),
        }
    }

    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::NotFound {
            code,
            message: message.into(),
        }
    }

    pub fn payload_too_large() -> Self {
        Self::PayloadTooLarge {
            code: "payloadTooLarge",
            message: "Request body exceeds the 64 KiB limit".to_string(),
        }
    }

    pub fn unprocessable(code: &'static str, message: impl Into<String>) -> Self {
        Self::Unprocessable {
            code,
            message: message.into(),
        }
    }

    pub fn too_many_requests(code: &'static str, message: impl Into<String>) -> Self {
        Self::TooManyRequests {
            code,
            message: message.into(),
        }
    }

    /// Log the internal failure server-side and return a safe generic 500 error to callers.
    pub fn internal<E: std::fmt::Display>(context: &'static str, err: E) -> Self {
        tracing::error!(context = context, error = %err, "internal server error");
        Self::Internal
    }
}

impl From<RouteValidationError> for AppError {
    fn from(err: RouteValidationError) -> Self {
        match err {
            RouteValidationError::InvalidCoordinate(_) => {
                Self::bad_request("invalidCoordinate", err.to_string())
            }
            RouteValidationError::InvalidDepartureHour => {
                Self::bad_request("invalidDepartureHour", err.to_string())
            }
            RouteValidationError::OutOfJakarta(_) => {
                Self::unprocessable("outOfJakarta", err.to_string())
            }
        }
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, code, message) = match self {
            Self::BadRequest { code, message } => (StatusCode::BAD_REQUEST, code, message),
            Self::Unauthorized { code, message } => (StatusCode::UNAUTHORIZED, code, message),
            Self::Forbidden { code, message } => (StatusCode::FORBIDDEN, code, message),
            Self::NotFound { code, message } => (StatusCode::NOT_FOUND, code, message),
            Self::PayloadTooLarge { code, message } => {
                (StatusCode::PAYLOAD_TOO_LARGE, code, message)
            }
            Self::Unprocessable { code, message } => {
                (StatusCode::UNPROCESSABLE_ENTITY, code, message)
            }
            Self::TooManyRequests { code, message } => {
                (StatusCode::TOO_MANY_REQUESTS, code, message)
            }
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "internalError",
                "Internal server error".to_string(),
            ),
        };

        (
            status,
            Json(ApiErrorBody {
                error: message,
                code: code.to_string(),
            }),
        )
            .into_response()
    }
}
