"""Stable errors raised by the hosted Swig API client."""

from __future__ import annotations

from collections.abc import Mapping

import httpx


class SwigDeveloperSdkError(Exception):
    """``grpc_code`` is the numeric gRPC status an API error body carried, if any."""

    def __init__(
        self,
        message: str,
        code: str,
        status_code: int,
        details: object | None = None,
        grpc_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.details = details
        self.grpc_code = grpc_code

    @classmethod
    def from_response(
        cls,
        response: httpx.Response,
        body: object | None,
    ) -> SwigDeveloperSdkError:
        if isinstance(body, Mapping):
            nested = body.get("error")
            if isinstance(nested, Mapping):
                details = nested.get("details")
                return cls(
                    _optional_string(nested.get("message"))
                    or f"Request failed with status {response.status_code}",
                    _optional_string(nested.get("code"))
                    or f"HTTP_{response.status_code}",
                    response.status_code,
                    details,
                    _grpc_code(nested.get("code")),
                )
            details = body.get("details")
            return cls(
                _optional_string(body.get("message"))
                or f"Request failed with status {response.status_code}",
                _optional_string(body.get("code")) or f"HTTP_{response.status_code}",
                response.status_code,
                details,
                _grpc_code(body.get("code")),
            )
        return cls(
            f"Request failed with status {response.status_code}",
            f"HTTP_{response.status_code}",
            response.status_code,
            None,
        )


class SwigConnectionError(SwigDeveloperSdkError):
    """The API could not be reached; the original transport error is the cause."""

    def __init__(self, message: str = "Could not connect to the Swig API") -> None:
        super().__init__(message, "NETWORK_ERROR", 0)


class SwigTimeoutError(SwigConnectionError):
    """An HTTP connect, read, write, or pool timeout expired."""

    def __init__(self) -> None:
        super().__init__("The Swig API request timed out")
        self.code = "TIMEOUT_ERROR"


class SwigResponseError(SwigDeveloperSdkError, ValueError):
    """A successful API response violates the expected response contract.

    Also inherits ValueError to preserve existing response-validation catches.
    The status is 502 so framework adapters can distinguish an upstream contract
    failure from invalid caller input.
    """

    def __init__(self, message: str, code: str = "INVALID_RESPONSE") -> None:
        super().__init__(message, code, 502)


class SwigOracleQuoteError(SwigDeveloperSdkError):
    """An oracle quote could not be fetched or used; ``code`` names why.

    The quote endpoint refuses with ORACLE_PLAN_REQUIRED,
    ORACLE_QUOTE_NOT_AVAILABLE, ORACLE_QUOTE_INVALID_REQUEST,
    ORACLE_QUOTE_RATE_LIMITED or ORACLE_QUOTE_UNAVAILABLE (temporary: retry
    later), keeping the server's message and status. ``OracleQuote.charge``
    raises ORACLE_MINT_NOT_QUOTED and ORACLE_VALUE_TOO_LARGE, and
    ``attach_oracle_quote`` raises ORACLE_TRANSACTION_SIGNED,
    ORACLE_SIGN_V2_MISSING and ORACLE_TRANSACTION_TOO_LARGE, all with status 400.
    """


def _optional_string(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _grpc_code(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None
