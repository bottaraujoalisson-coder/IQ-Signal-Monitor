"""
Mirror of root /server.py so running `uvicorn backend.main:app` or `uvicorn server:app`
provides the exact same PRACTICE/REAL + Auto-Trade + 1s pre-close API contract.
"""

from server import app  # noqa: F401
