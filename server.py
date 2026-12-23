"""
IQ Signal Monitor — Backend Local Python (FastAPI + iqoptionapi)
=================================================================
Recursos:
- Inicializa SEMPRE na conta PRACTICE (api.change_balance("PRACTICE")).
- Troca segura de conta PRACTICE / REAL via POST /api/account/mode.
- Leitura em tempo real a cada 1 segundo com disparo 10 segundos antes do fechamento da vela.
- Estratégias: SMA 100 + MACD + RSI, Velas Consecutivas e Personalizada (até 10 ativos).
- Modo Apenas Sinais (padrão) ou Sinais + Auto-Trade (Binária/Turbo e Digital).
- Trava rigorosa de Stop Win e Stop Loss diários com pausa automática + alerta no Telegram.
- Rastreamento de WIN / LOSS / EMPATE no histórico e envio do resultado ao Telegram.

Execução:
    pip install fastapi uvicorn requests git+https://github.com/iqoptionapi/iqoptionapi.git
    uvicorn server:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Literal, Optional

import requests
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

try:
    from iqoptionapi.stable_api import IQ_Option  # type: ignore
except ImportError:
    IQ_Option = None  # type: ignore


POLL_INTERVAL_SECONDS = 1.0
PRE_CLOSE_TRIGGER_SECONDS = 10
MAX_MONITOR_SLOTS = 10

app = FastAPI(title="IQ Signal Monitor Backend", version="3.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Modelos de Requisição / Resposta
# ---------------------------------------------------------------------------
class ConnectRequest(BaseModel):
    email: str
    password: str
    telegram_token: str = ""
    telegram_chat_id: str = ""
    two_fa_code: Optional[str] = None


class AccountModeRequest(BaseModel):
    mode: Literal["PRACTICE", "REAL"]


class MonitorSlotPayload(BaseModel):
    id: str = "slot-1"
    asset: str = ""
    timeframe: int = 60
    strategy: str = "sma100_macd_rsi"
    params: dict[str, Any] = Field(default_factory=dict)
    script_name: Optional[str] = None
    script_code: Optional[str] = None


class MonitorStartRequest(BaseModel):
    asset: str = ""
    timeframe: int = 60
    strategy: str = "sma100_macd_rsi"
    params: dict[str, Any] = Field(default_factory=dict)
    auto_trade: bool = False
    market_type: Literal["binary", "digital"] = "binary"
    amount: float = 2.0
    expiration: int = 1
    stop_win: float = 20.0
    stop_loss: float = 10.0
    monitors: Optional[list[MonitorSlotPayload]] = None
    telegram_token: Optional[str] = None
    telegram_chat_id: Optional[str] = None


class TelegramTestRequest(BaseModel):
    telegram_token: str
    telegram_chat_id: str


class TelegramSendRequest(BaseModel):
    telegram_token: str
    telegram_chat_id: str
    text: str


class TelegramDetectRequest(BaseModel):
    telegram_token: str


# ---------------------------------------------------------------------------
# Utilitários de Telegram e Estratégias
# ---------------------------------------------------------------------------
def extract_chats_from_updates(updates_result: list[dict[str, Any]]) -> list[dict[str, str]]:
    chats: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in updates_result:
        chat = (
            (item.get("message") or {}).get("chat")
            or (item.get("edited_message") or {}).get("chat")
            or (item.get("channel_post") or {}).get("chat")
            or (item.get("edited_channel_post") or {}).get("chat")
            or (item.get("my_chat_member") or {}).get("chat")
            or (item.get("chat_member") or {}).get("chat")
            or ((item.get("callback_query") or {}).get("message") or {}).get("chat")
        )
        if chat and chat.get("id") is not None:
            cid = str(chat["id"])
            if cid not in seen:
                seen.add(cid)
                chats.append({
                    "chat_id": cid,
                    "title": chat.get("title") or chat.get("first_name") or chat.get("username") or cid,
                    "type": chat.get("type", "private"),
                })
    return chats


def send_telegram_detailed(token: str, chat_id: str, text: str) -> tuple[bool, Optional[str], Optional[str]]:
    clean_token = token.strip()
    clean_chat_id = chat_id.strip()
    if not clean_token or not clean_chat_id:
        return False, "Informe o Bot Token e o Chat ID numérico do Telegram.", None
    url = f"https://api.telegram.org/bot{clean_token}/sendMessage"
    try:
        resp = requests.post(
            url,
            json={"chat_id": clean_chat_id, "text": text},
            timeout=10,
        )
        data = resp.json()
        if resp.ok and data.get("ok"):
            return True, None, None
        desc = str(data.get("description") or "Falha ao enviar mensagem pelo Telegram.")
        try:
            me = requests.get(f"https://api.telegram.org/bot{clean_token}/getMe", timeout=6).json()
            bot_user = str((me.get("result") or {}).get("username") or "")
            upd = requests.get(f"https://api.telegram.org/bot{clean_token}/getUpdates", timeout=6).json()
            chats = extract_chats_from_updates(upd.get("result", [])) if upd.get("ok") else []
            first_cid = chats[0]["chat_id"] if chats else None
            if bot_user and clean_chat_id.lstrip("@").lower() == bot_user.lower():
                if first_cid:
                    return (
                        False,
                        f'"{clean_chat_id}" é o @username do próprio bot (@{bot_user}). Use seu Chat ID numérico detectado: {first_cid}.',
                        first_cid,
                    )
                return (
                    False,
                    f'"{clean_chat_id}" é o @username do próprio bot (@{bot_user}). Abra @{bot_user} no Telegram, envie /start e clique em "Detectar Chat ID".',
                    None,
                )
            if first_cid and "chat not found" in desc.lower():
                return (
                    False,
                    f'Chat "{clean_chat_id}" não encontrado. Chat ID detectado via /start: {first_cid}.',
                    first_cid,
                )
        except Exception:
            pass
        return False, desc, None
    except Exception as exc:
        return False, str(exc), None


def send_telegram_message(token: str, chat_id: str, text: str) -> bool:
    ok, _, _ = send_telegram_detailed(token, chat_id, text)
    return ok


def normalize_candle(raw: dict[str, Any]) -> dict[str, Any]:
    return {
        "open": float(raw.get("open", 0.0)),
        "close": float(raw.get("close", 0.0)),
        "high": float(raw.get("max", raw.get("high", raw.get("close", 0.0)))),
        "low": float(raw.get("min", raw.get("low", raw.get("close", 0.0)))),
        "volume": float(raw.get("volume", 0.0)),
        "to": int(raw.get("to", int(time.time()))),
    }


def compute_ema(values: list[float], period: int) -> list[Optional[float]]:
    out: list[Optional[float]] = [None] * len(values)
    if period <= 0 or len(values) < period:
        return out
    k = 2.0 / (period + 1.0)
    ema = sum(values[:period]) / period
    out[period - 1] = ema
    for idx in range(period, len(values)):
        ema = values[idx] * k + ema * (1.0 - k)
        out[idx] = ema
    return out


def compute_rsi(values: list[float], period: int = 14) -> Optional[float]:
    if len(values) <= period:
        return None
    gains = 0.0
    losses = 0.0
    for i in range(1, period + 1):
        diff = values[i] - values[i - 1]
        if diff >= 0:
            gains += diff
        else:
            losses += -diff
    avg_gain = gains / period
    avg_loss = losses / period
    for i in range(period + 1, len(values)):
        diff = values[i] - values[i - 1]
        gain = diff if diff > 0 else 0.0
        loss = -diff if diff < 0 else 0.0
        avg_gain = (avg_gain * (period - 1) + gain) / period
        avg_loss = (avg_loss * (period - 1) + loss) / period
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))


def get_expiration_minutes_for_timeframe(timeframe_sec: int) -> int:
    if timeframe_sec >= 900:
        return 15
    if timeframe_sec >= 300:
        return 5
    return 1


def get_standard_candle_bounds(now_sec: int, timeframe_sec: int) -> tuple[int, int, int]:
    tf = max(60, int(timeframe_sec))
    candle_from = (int(now_sec) // tf) * tf
    candle_to = candle_from + tf
    seconds_left = max(1, candle_to - int(now_sec))
    return candle_from, candle_to, seconds_left


def evaluate_sma100_macd_rsi(candles: list[dict[str, Any]]) -> Optional[str]:
    if len(candles) < 106:
        return None
    closes = [c["close"] for c in candles]
    sma100 = sum(closes[-100:]) / 100.0
    prev_sma100 = sum(closes[-101:-1]) / 100.0
    ema12 = compute_ema(closes, 12)
    ema26 = compute_ema(closes, 26)

    macd_vals: list[float] = []
    for a, b in zip(ema12, ema26):
        if a is not None and b is not None:
            macd_vals.append(a - b)

    if len(macd_vals) < 12:
        return None

    sig_line = compute_ema(macd_vals, 9)
    if sig_line[-1] is None or sig_line[-2] is None or sig_line[-3] is None:
        return None

    hist = macd_vals[-1] - sig_line[-1]
    prev_hist = macd_vals[-2] - sig_line[-2]
    prev_prev_hist = macd_vals[-3] - sig_line[-3]
    rsi = compute_rsi(closes, 14)
    if rsi is None:
        return None

    last_candle = candles[-1]
    last_close = last_candle["close"]
    last_open = last_candle["open"]
    is_bull_candle = last_close > last_open
    is_bear_candle = last_close < last_open

    bull_impulse = hist > 0 and hist > prev_hist and (prev_hist <= 0 or prev_hist <= prev_prev_hist)
    bear_impulse = hist < 0 and hist < prev_hist and (prev_hist >= 0 or prev_hist >= prev_prev_hist)

    if (
        is_bull_candle
        and last_close > sma100
        and sma100 >= prev_sma100
        and bull_impulse
        and 52.0 <= rsi <= 68.0
    ):
        return "CALL"
    if (
        is_bear_candle
        and last_close < sma100
        and sma100 <= prev_sma100
        and bear_impulse
        and 32.0 <= rsi <= 48.0
    ):
        return "PUT"
    return None


def evaluate_consecutive_candles(candles: list[dict[str, Any]], threshold: int) -> Optional[str]:
    safe_n = max(2, int(threshold))
    if len(candles) < safe_n:
        return None
    recent = candles[-safe_n:]
    if len(candles) >= 10:
        sample = candles[-10:]
        avg_range = sum(max(0.0, c["high"] - c["low"]) for c in sample) / len(sample)
        last_body = abs(recent[-1]["close"] - recent[-1]["open"])
        if avg_range > 0 and last_body < avg_range * 0.12:
            return None
    bulls = all(c["close"] > c["open"] for c in recent)
    bears = all(c["close"] < c["open"] for c in recent)
    if bulls:
        return "PUT"
    if bears:
        return "CALL"
    return None


def evaluate_outcome(direction: str, entry_price: float, exit_price: float) -> str:
    diff = exit_price - entry_price
    if abs(diff) < 1e-9:
        return "TIE"
    if direction == "CALL":
        return "WIN" if diff > 0 else "LOSS"
    return "WIN" if diff < 0 else "LOSS"


# ---------------------------------------------------------------------------
# Estado do Robô em Memória (nenhuma credencial é gravada em disco)
# ---------------------------------------------------------------------------
class BotState:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.api: Any = None
        self.connected = False
        self.monitoring = False
        self.account_mode: Literal["PRACTICE", "REAL"] = "PRACTICE"
        self.balance: float = 0.0
        self.session_pnl: float = 0.0
        self.wins: int = 0
        self.losses: int = 0
        self.ties: int = 0
        self.stop_reason: Optional[str] = None

        self.auto_trade: bool = False
        self.market_type: Literal["binary", "digital"] = "binary"
        self.amount: float = 2.0
        self.expiration: int = 1
        self.stop_win: float = 20.0
        self.stop_loss: float = 10.0

        self.telegram_token: str = ""
        self.telegram_chat_id: str = ""
        self.slots: list[dict[str, Any]] = []
        self.signals: list[dict[str, Any]] = []
        self.open_assets_cache: dict[str, dict[str, Any]] = {}
        self.open_assets_updated_at: float = 0.0
        self.stop_event = threading.Event()
        self.worker_thread: Optional[threading.Thread] = None

    def refresh_open_assets(self, force: bool = False) -> list[dict[str, Any]]:
        now = time.time()
        if not force and self.open_assets_cache and (now - self.open_assets_updated_at) < 30.0:
            items = list(self.open_assets_cache.values())
            items.sort(key=lambda x: (not x["is_open"], -x.get("score", 0), -x.get("volatility", 0), x["symbol"]))
            return items

        if not self.api or not self.connected:
            return []

        catalog: dict[str, dict[str, Any]] = {}
        profits: dict[str, Any] = {}
        try:
            profits = self.api.get_all_profit() or {}
        except Exception:
            profits = {}

        def classify_cat(sym: str, markets: list[str]) -> str:
            if sym.endswith("-OTC") or "OTC" in sym:
                return "otc"
            if any(m in ("commodity", "commodities") for m in markets) or sym in ("XAUUSD", "XAGUSD", "USOIL", "UKOIL", "NGAS"):
                return "commodities"
            if any(m in ("index", "indices") for m in markets) or sym.startswith(("US100", "US500", "US30", "GER40", "UK100", "JP225")):
                return "indices"
            if "crypto" in markets or any(sym.startswith(p) for p in ("BTC", "ETH", "SOL", "XRP", "LTC", "DOGE", "ADA", "BNB", "AVAX", "LINK", "DOT", "TON")):
                return "crypto"
            if "cfd" in markets or "equities" in markets:
                return "stocks"
            if len(sym) == 6 and sym.isalpha():
                return "forex"
            return "stocks" if len(sym) <= 6 else "other"

        try:
            all_open = self.api.get_all_open_time() or {}
            # Iterate ALL market categories returned by IQ Option (binary, turbo, digital, cfd, forex, crypto, etc.)
            for market_key, section in all_open.items():
                if not isinstance(section, dict):
                    continue
                for sym, info in section.items():
                    clean = str(sym).strip().upper()
                    if not clean:
                        continue
                    is_open = bool((info or {}).get("open", False)) if isinstance(info, dict) else False

                    # Extract best payout percentage for this symbol if available
                    payout = 82.0
                    p_info = profits.get(clean) or profits.get(sym)
                    if isinstance(p_info, dict):
                        best_p = 0.0
                        for val in p_info.values():
                            if isinstance(val, (int, float)) and val > best_p:
                                best_p = float(val)
                        if best_p > 0:
                            payout = round(best_p * 100.0 if best_p <= 1.0 else best_p, 1)

                    existing = catalog.get(clean)
                    if not existing:
                        markets = [str(market_key)]
                        category = classify_cat(clean, markets)
                        popularity = 90.0 if len(markets) > 1 or category in ("otc", "crypto") else 78.0
                        volatility = round(min(98.0, 55.0 + (payout - 70.0) * 0.9), 1) if is_open else 0.0
                        rating = round(payout * 0.55 + popularity * 0.45, 1)
                        score = round(volatility * 0.45 + payout * 0.35 + popularity * 0.20, 1)
                        catalog[clean] = {
                            "symbol": clean,
                            "category": category,
                            "is_open": is_open,
                            "markets": markets,
                            "volatility": volatility,
                            "payout": payout,
                            "popularity": popularity,
                            "rating": rating,
                            "score": score,
                        }
                    else:
                        if str(market_key) not in existing["markets"]:
                            existing["markets"].append(str(market_key))
                        if is_open:
                            existing["is_open"] = True
                        if payout > existing["payout"]:
                            existing["payout"] = payout
                        existing["category"] = classify_cat(clean, existing["markets"])
                        existing["popularity"] = min(98.0, 74.0 + len(existing["markets"]) * 6.0)
                        existing["volatility"] = (
                            round(min(98.0, 55.0 + (existing["payout"] - 70.0) * 0.9 + len(existing["markets"]) * 2.5), 1)
                            if existing["is_open"]
                            else 0.0
                        )
                        existing["rating"] = round(existing["payout"] * 0.55 + existing["popularity"] * 0.45, 1)
                        existing["score"] = round(
                            existing["volatility"] * 0.45 + existing["payout"] * 0.35 + existing["popularity"] * 0.20,
                            1,
                        )

            self.open_assets_cache = catalog
            self.open_assets_updated_at = now
        except Exception:
            pass

        items = list(self.open_assets_cache.values())
        items.sort(key=lambda x: (not x["is_open"], -x.get("score", 0), -x.get("volatility", 0), x["symbol"]))
        return items

    def is_asset_open(self, symbol: str) -> Optional[bool]:
        self.refresh_open_assets(force=False)
        entry = self.open_assets_cache.get(symbol.strip().upper())
        if not entry:
            return None
        return bool(entry.get("is_open", False))

    def risk_limit_hit(self) -> Optional[str]:
        if self.stop_win > 0 and self.session_pnl >= self.stop_win:
            return "STOP_WIN"
        if self.stop_loss > 0 and self.session_pnl <= -abs(self.stop_loss):
            return "STOP_LOSS"
        return None

    def refresh_balance(self) -> float:
        if self.api and self.connected:
            try:
                bal = float(self.api.get_balance())
                self.balance = round(bal, 2)
            except Exception:
                pass
        return self.balance

    def check_order_result_async(
        self,
        signal_id: str,
        asset: str,
        direction: str,
        entry_price: float,
        order_id: Optional[str],
        market_type: str,
        expiration: int,
        timeframe: int,
        trigger_candle_to: int,
    ) -> None:
        """Acompanha o fechamento da operação / vela padronizada, atualiza placar e envia WIN/LOSS no Telegram."""
        try:
            outcome = "TIE"
            pnl: Optional[float] = None
            exit_price: Optional[float] = None

            if order_id and self.api:
                # Verifica resultado oficial na IQ Option
                profit: Optional[float] = None
                if market_type == "digital":
                    wait_deadline = time.time() + (expiration * 60) + 30
                    while time.time() < wait_deadline and self.connected:
                        try:
                            checked, gain = self.api.check_win_digital_v2(int(order_id))
                            if checked:
                                profit = float(gain)
                                break
                        except Exception:
                            try:
                                res = self.api.check_win_digital(int(order_id), polling_time=2)
                                if res is not None:
                                    profit = float(res)
                                    break
                            except Exception:
                                pass
                        time.sleep(2.0)
                else:
                    try:
                        status_str, gain = self.api.check_win_v4(int(order_id))
                        if status_str == "win":
                            profit = abs(float(gain))
                        elif status_str == "loose":
                            profit = -abs(float(gain)) if float(gain) != 0 else -self.amount
                        else:
                            profit = 0.0
                    except Exception:
                        try:
                            profit = float(self.api.check_win_v3(int(order_id)))
                        except Exception:
                            profit = None

                if profit is not None:
                    pnl = round(profit, 2)
                    if profit > 0:
                        outcome = "WIN"
                    elif profit < 0:
                        outcome = "LOSS"
                    else:
                        outcome = "TIE"
            else:
                # Modo Somente Sinal: aguarda o fechamento exato da vela de expiração (mesma duração do timeframe)
                resolve_at = trigger_candle_to + timeframe + 2
                wait_sec = max(10.0, resolve_at - time.time())
                self.stop_event.wait(wait_sec)
                if self.api and self.connected:
                    try:
                        latest = self.api.get_candles(asset, timeframe, 3, time.time())
                        if latest:
                            exit_price = float(latest[-1]["close"])
                            outcome = evaluate_outcome(direction, entry_price, exit_price)
                    except Exception:
                        pass

            with self.lock:
                if outcome == "WIN":
                    self.wins += 1
                elif outcome == "LOSS":
                    self.losses += 1
                else:
                    self.ties += 1

                if pnl is not None:
                    self.session_pnl = round(self.session_pnl + pnl, 2)
                    self.refresh_balance()

                for sig in self.signals:
                    if sig["id"] == signal_id:
                        sig["result"] = outcome
                        sig["pnl"] = pnl
                        sig["exit_price"] = exit_price
                        icon = "✅ WIN" if outcome == "WIN" else "❌ LOSS" if outcome == "LOSS" else "⚪ EMPATE"
                        lines = [
                            f"{icon} — {asset} ({direction})",
                            f"• Entrada: {entry_price:.5f}",
                        ]
                        if order_id:
                            pnl_str = f"+${pnl:.2f}" if (pnl or 0) >= 0 else f"-${abs(pnl or 0):.2f}"
                            lines.append(f"• Ordem: {order_id} | Resultado: {pnl_str}")
                        pnl_total = f"+${self.session_pnl:.2f}" if self.session_pnl >= 0 else f"-${abs(self.session_pnl):.2f}"
                        lines.append(
                            f"• Placar Sessão: {self.wins}W / {self.losses}L | P&L: {pnl_total}"
                        )
                        sig["result_telegram_sent"] = send_telegram_message(
                            self.telegram_token,
                            self.telegram_chat_id,
                            "\n".join(lines),
                        )
                        break

                # Checagem automática de Stop Win / Stop Loss
                if self.auto_trade and self.monitoring:
                    limit_hit = self.risk_limit_hit()
                    if limit_hit:
                        self.monitoring = False
                        self.stop_event.set()
                        if limit_hit == "STOP_WIN":
                            self.stop_reason = (
                                f"Stop Win diário atingido (+${self.session_pnl:.2f} >= ${self.stop_win:.2f}). "
                                "Robô pausado automaticamente."
                            )
                        else:
                            self.stop_reason = (
                                f"Stop Loss diário atingido (-${abs(self.session_pnl):.2f} <= -${self.stop_loss:.2f}). "
                                "Robô pausado automaticamente."
                            )
                        send_telegram_message(
                            self.telegram_token,
                            self.telegram_chat_id,
                            f"🛑 ALERTA DE RISCO — {self.stop_reason}",
                        )
        except Exception:
            pass

    def monitor_loop(self) -> None:
        """Loop de leitura a cada 1 segundo com disparo 10s antes do fechamento da vela."""
        while not self.stop_event.is_set():
            loop_start = time.time()
            with self.lock:
                if not self.connected or not self.monitoring or not self.api:
                    break
                slots_snapshot = list(self.slots)

            now_sec = int(time.time())
            for slot in slots_snapshot:
                if self.stop_event.is_set():
                    break
                try:
                    tf = int(slot["timeframe"])
                    catalog_open = self.is_asset_open(slot["asset"])
                    if catalog_open is False:
                        with self.lock:
                            slot["market_open"] = False
                            slot["market_status"] = "CLOSED"
                            slot["seconds_to_close"] = None
                            slot["error"] = (
                                "Mercado fechado na IQ Option no momento — gráfico pausado e nenhum sinal ou ordem será disparado até a abertura."
                            )
                        continue

                    count_fetch = (
                        310
                        if slot["strategy"] == "quadcode_script"
                        else 140
                        if slot["strategy"] == "sma100_macd_rsi"
                        else 60
                    )
                    raw_candles = self.api.get_candles(
                        slot["asset"], tf, count_fetch, time.time()
                    )
                    if not raw_candles:
                        continue
                    candles = [normalize_candle(c) for c in raw_candles]
                    last_candle = candles[-1]
                    max_lag = max(120, tf * 2)
                    is_fresh = (now_sec - int(last_candle["to"])) <= max_lag

                    if not is_fresh:
                        with self.lock:
                            slot["candles"] = candles[-310:]
                            slot["last_candle"] = last_candle
                            slot["candle_count"] = len(candles)
                            slot["market_open"] = False
                            slot["market_status"] = "CLOSED"
                            slot["seconds_to_close"] = None
                            slot["error"] = (
                                "Mercado fechado na IQ Option no momento — gráfico pausado e nenhum sinal ou ordem será disparado até a abertura."
                            )
                        continue

                    _, aligned_to, seconds_left = get_standard_candle_bounds(now_sec, tf)
                    # Alinha o timestamp de fechamento da vela atual ao limite padronizado do timeframe
                    candle_to = int(last_candle["to"]) if abs(int(last_candle["to"]) - aligned_to) <= tf else aligned_to
                    slot_expiration = get_expiration_minutes_for_timeframe(tf)

                    with self.lock:
                        slot["candles"] = candles[-310:]
                        slot["last_candle"] = last_candle
                        slot["candle_count"] = len(candles)
                        slot["market_open"] = True
                        slot["market_status"] = "OPEN"
                        slot["seconds_to_close"] = seconds_left
                        slot["error"] = None

                    # Disparo 10 segundos antes do fechamento da vela padronizada (uma única vez por vela)
                    if 0 < seconds_left <= PRE_CLOSE_TRIGGER_SECONDS and candle_to > slot["last_signal_to"]:
                        direction: Optional[str] = None
                        source_label = "Estratégia"

                        if slot["strategy"] == "sma100_macd_rsi":
                            source_label = "SMA 100 + MACD + RSI"
                            direction = evaluate_sma100_macd_rsi(candles)
                        elif slot["strategy"] == "consecutive_candles":
                            n_candles = int(slot.get("params", {}).get("consecutive_candles", 3))
                            source_label = f"Velas ({n_candles}x)"
                            direction = evaluate_consecutive_candles(candles, n_candles)

                        if direction:
                            with self.lock:
                                slot["last_signal_to"] = candle_to
                                slot["last_signal"] = direction

                                # Trava estrita: nunca abre ordem se auto_trade=False ou Stop atingido
                                # Expiração sempre sincronizada 1:1 com a duração da vela (M1=1m, M5=5m, M15=15m)
                                order_id: Optional[str] = None
                                order_executed = False
                                if self.auto_trade and not self.risk_limit_hit():
                                    try:
                                        if self.market_type == "digital":
                                            ok, oid = self.api.buy_digital_spot_v2(
                                                slot["asset"],
                                                self.amount,
                                                direction.upper(),
                                                slot_expiration,
                                            )
                                        else:
                                            ok, oid = self.api.buy(
                                                self.amount,
                                                slot["asset"],
                                                direction.lower(),
                                                slot_expiration,
                                            )
                                        if ok and oid:
                                            order_id = str(oid)
                                            order_executed = True
                                    except Exception:
                                        order_id = None
                                        order_executed = False

                                signal_id = str(uuid.uuid4())
                                now_iso = datetime.now(timezone.utc).isoformat()
                                emoji = "🟢" if direction == "CALL" else "🔴"
                                order_note = (
                                    f"ORDEM {order_id} ({self.market_type.upper()}, ${self.amount:.2f}, {slot_expiration}m)"
                                    if order_executed and order_id
                                    else f"Somente Sinal (Exp. {slot_expiration}m)"
                                )
                                tg_text = (
                                    f"{emoji} SINAL {direction} — {slot['asset']}\n"
                                    f"• Timeframe: M{tf // 60} ({tf}s) | Expiração: {slot_expiration} min\n"
                                    f"• Preço: {last_candle['close']:.5f}\n"
                                    f"• Disparo: {seconds_left}s antes do fechamento\n"
                                    f"• Estratégia: {source_label}\n"
                                    f"• Conta: {self.account_mode} | {order_note}"
                                )
                                tg_sent, tg_err, _ = send_telegram_detailed(
                                    self.telegram_token,
                                    self.telegram_chat_id,
                                    tg_text,
                                )

                                signal_item = {
                                    "id": signal_id,
                                    "timestamp": now_iso,
                                    "asset": slot["asset"],
                                    "timeframe": tf,
                                    "direction": direction,
                                    "price": last_candle["close"],
                                    "telegram_sent": tg_sent,
                                    "telegram_error": tg_err,
                                    "source": source_label,
                                    "order_id": order_id,
                                    "order_executed": order_executed,
                                    "result": "PENDING",
                                    "pnl": None,
                                    "result_telegram_sent": False,
                                    "trigger_seconds_left": seconds_left,
                                    "account_mode": self.account_mode,
                                    "market_type": self.market_type if order_executed else None,
                                    "expiration": slot_expiration,
                                }
                                self.signals.insert(0, signal_item)
                                self.signals = self.signals[:150]

                            # Thread dedicada para checar WIN/LOSS e enviar resultado ao Telegram
                            checker = threading.Thread(
                                target=self.check_order_result_async,
                                args=(
                                    signal_id,
                                    slot["asset"],
                                    direction,
                                    last_candle["close"],
                                    order_id,
                                    self.market_type,
                                    slot_expiration,
                                    tf,
                                    candle_to,
                                ),
                                daemon=True,
                            )
                            checker.start()
                except Exception as exc:
                    with self.lock:
                        slot["error"] = str(exc)

            elapsed = time.time() - loop_start
            sleep_for = max(0.05, POLL_INTERVAL_SECONDS - elapsed)
            self.stop_event.wait(sleep_for)


state = BotState()


# ---------------------------------------------------------------------------
# Endpoints REST
# ---------------------------------------------------------------------------
@app.get("/api/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "status": "healthy",
        "default_account_mode": "PRACTICE",
        "poll_interval_ms": int(POLL_INTERVAL_SECONDS * 1000),
        "pre_close_trigger_seconds": PRE_CLOSE_TRIGGER_SECONDS,
        "max_monitors": MAX_MONITOR_SLOTS,
    }


@app.post("/api/connect")
def connect_iq(req: ConnectRequest) -> dict[str, Any]:
    if IQ_Option is None:
        raise HTTPException(
            status_code=500,
            detail="Biblioteca iqoptionapi não instalada. Instale com: pip install git+https://github.com/iqoptionapi/iqoptionapi.git",
        )

    with state.lock:
        state.telegram_token = req.telegram_token.strip()
        state.telegram_chat_id = req.telegram_chat_id.strip()

        api = IQ_Option(req.email.strip(), req.password)
        check, reason = api.connect(req.two_fa_code) if req.two_fa_code else api.connect()

        if not check:
            state.connected = False
            state.api = None
            reason_str = str(reason or "Credenciais recusadas pela IQ Option. Verifique e-mail e senha.")
            if "2fa" in reason_str.lower() or "verify" in reason_str.lower():
                return {
                    "connected": False,
                    "requires_2fa": True,
                    "message": "A IQ Option solicitou código 2FA. Informe o código e tente novamente.",
                }
            raise HTTPException(status_code=401, detail=reason_str)

        # REGRA DE SEGURANÇA: SEMPRE inicializar em conta PRACTICE
        api.change_balance("PRACTICE")
        state.api = api
        state.connected = True
        state.account_mode = "PRACTICE"
        state.stop_reason = None
        bal = state.refresh_balance()
        state.refresh_open_assets(force=True)

        return {
            "connected": True,
            "requires_2fa": False,
            "mode": "PRACTICE",
            "balance": bal,
            "message": f"Conectado à IQ Option. Conta PRACTICE iniciada (Saldo: ${bal:,.2f}).",
        }


@app.get("/api/assets")
def get_available_assets(refresh: bool = False) -> dict[str, Any]:
    with state.lock:
        if not state.connected or not state.api:
            raise HTTPException(status_code=401, detail="Conecte-se à IQ Option para listar os ativos abertos.")
        assets = state.refresh_open_assets(force=refresh)
        top10 = [a for a in assets if a.get("is_open")][:MAX_MONITOR_SLOTS]
        open_count = sum(1 for a in assets if a.get("is_open"))
        return {
            "ok": True,
            "assets": assets,
            "top10": top10,
            "total_count": len(assets),
            "open_count": open_count,
        }


@app.post("/api/disconnect")
def disconnect_iq() -> dict[str, Any]:
    with state.lock:
        state.monitoring = False
        state.stop_event.set()
        state.connected = False
        state.api = None
        return {"ok": True, "connected": False, "message": "Desconectado com segurança."}


@app.post("/api/account/mode")
def set_account_mode(req: AccountModeRequest) -> dict[str, Any]:
    with state.lock:
        if not state.connected or not state.api:
            raise HTTPException(status_code=401, detail="Conecte-se à IQ Option primeiro.")

        state.api.change_balance(req.mode)
        state.account_mode = req.mode
        state.stop_reason = None
        bal = state.refresh_balance()
        return {
            "ok": True,
            "mode": state.account_mode,
            "balance": bal,
            "message": (
                "Conta REAL ativada — atenção: operações em Auto-Trade usam dinheiro real."
                if req.mode == "REAL"
                else "Conta PRACTICE (Treinamento) ativada."
            ),
        }


@app.get("/api/account/balance")
def get_account_balance() -> dict[str, Any]:
    with state.lock:
        bal = state.refresh_balance() if state.connected else state.balance
        return {
            "mode": state.account_mode,
            "balance": bal,
            "session_pnl": round(state.session_pnl, 2),
            "wins": state.wins,
            "losses": state.losses,
            "ties": state.ties,
            "stop_reason": state.stop_reason,
        }


@app.get("/api/status")
def get_status() -> dict[str, Any]:
    with state.lock:
        bal = state.refresh_balance() if state.connected else state.balance
        primary = state.slots[0] if state.slots else None
        monitors = [
            {
                "id": s["id"],
                "asset": s["asset"],
                "timeframe": s["timeframe"],
                "strategy": s["strategy"],
                "monitoring": state.monitoring and bool(s.get("market_open", True)),
                "market_open": s.get("market_open", True),
                "market_status": s.get("market_status", "UNKNOWN"),
                "candle_count": s.get("candle_count", 0),
                "last_candle": s.get("last_candle"),
                "candles": s.get("candles", []),
                "last_signal": s.get("last_signal"),
                "seconds_to_close": s.get("seconds_to_close") if s.get("market_open", True) else None,
                "error": s.get("error"),
            }
            for s in state.slots
        ]
        return {
            "connected": state.connected,
            "monitoring": state.monitoring,
            "asset": primary["asset"] if primary else "",
            "timeframe": primary["timeframe"] if primary else 60,
            "last_candle": primary.get("last_candle") if primary else None,
            "candles": primary.get("candles", []) if primary else [],
            "monitors": monitors,
            "account_mode": state.account_mode,
            "balance": bal,
            "session_pnl": round(state.session_pnl, 2),
            "wins": state.wins,
            "losses": state.losses,
            "ties": state.ties,
            "auto_trade": state.auto_trade,
            "stop_reason": state.stop_reason,
            "seconds_to_close": primary.get("seconds_to_close") if primary and primary.get("market_open", True) else None,
        }


@app.post("/api/monitor/start")
def start_monitor(req: MonitorStartRequest) -> dict[str, Any]:
    with state.lock:
        if not state.connected or not state.api:
            raise HTTPException(status_code=401, detail="Conecte-se à IQ Option antes de monitorar.")
        if req.amount <= 0:
            raise HTTPException(status_code=400, detail="Valor da entrada deve ser maior que zero.")
        if req.expiration not in (1, 5, 15):
            raise HTTPException(status_code=400, detail="Expiração deve ser 1, 5 ou 15 minutos.")
        if req.stop_win <= 0 or req.stop_loss <= 0:
            raise HTTPException(status_code=400, detail="Stop Win e Stop Loss devem ser positivos.")

        state.stop_event.set()
        if state.worker_thread and state.worker_thread.is_alive():
            state.worker_thread.join(timeout=2.0)

        incoming = req.monitors[:MAX_MONITOR_SLOTS] if req.monitors else (
            [
                MonitorSlotPayload(
                    id="slot-1",
                    asset=req.asset,
                    timeframe=req.timeframe,
                    strategy=req.strategy,
                    params=req.params,
                )
            ]
            if req.asset.strip()
            else []
        )
        if not incoming:
            raise HTTPException(status_code=400, detail="Adicione pelo menos 1 ativo para monitorar.")

        state.auto_trade = bool(req.auto_trade)
        state.market_type = req.market_type
        state.amount = round(float(req.amount), 2)
        state.expiration = get_expiration_minutes_for_timeframe(int(incoming[0].timeframe))
        state.stop_win = round(float(req.stop_win), 2)
        state.stop_loss = round(float(req.stop_loss), 2)
        state.stop_reason = None
        if req.telegram_token and req.telegram_token.strip():
            state.telegram_token = req.telegram_token.strip()
        if req.telegram_chat_id and req.telegram_chat_id.strip():
            state.telegram_chat_id = req.telegram_chat_id.strip()

        state.slots = [
            {
                "id": item.id,
                "asset": item.asset.strip().upper(),
                "timeframe": int(item.timeframe),
                "strategy": item.strategy,
                "params": dict(item.params),
                "candles": [],
                "last_candle": None,
                "candle_count": 0,
                "last_signal_to": 0,
                "last_signal": None,
                "market_open": True,
                "market_status": "UNKNOWN",
                "seconds_to_close": None,
                "error": None,
            }
            for item in incoming
        ]

        state.stop_event = threading.Event()
        state.monitoring = True
        state.worker_thread = threading.Thread(target=state.monitor_loop, daemon=True)
        state.worker_thread.start()

        mode_label = (
            f"Sinais + Auto-Trade ({state.account_mode}, {state.market_type}, ${state.amount:.2f}, {state.expiration}m)"
            if state.auto_trade
            else f"Apenas Sinais ({state.account_mode})"
        )
        return {
            "ok": True,
            "monitoring": True,
            "active_count": len(state.slots),
            "auto_trade": state.auto_trade,
            "message": f"Monitoramento 1s iniciado em {len(state.slots)} ativo(s) — {mode_label}.",
        }


@app.post("/api/monitor/stop")
def stop_monitor() -> dict[str, Any]:
    with state.lock:
        state.monitoring = False
        state.stop_event.set()
        return {"ok": True, "monitoring": False, "active_count": 0, "message": "Monitoramento pausado."}


@app.post("/api/telegram/test")
def test_telegram(req: TelegramTestRequest) -> dict[str, Any]:
    ok, err_msg, suggested = send_telegram_detailed(
        req.telegram_token,
        req.telegram_chat_id,
        "✅ IQ Signal Monitor (server.py) — Teste de envio concluído!\nLeitura 1s · Disparo 10s pré-fechamento · Placar WIN/LOSS ativo.",
    )
    if not ok:
        raise HTTPException(
            status_code=400,
            detail=err_msg or "Falha ao enviar mensagem ao Telegram. Verifique Bot Token e Chat ID numérico.",
        )
    with state.lock:
        state.telegram_token = req.telegram_token.strip()
        state.telegram_chat_id = req.telegram_chat_id.strip()
    return {
        "ok": True,
        "sent": True,
        "resolved_chat_id": req.telegram_chat_id.strip(),
        "suggested_chat_id": suggested,
        "message": f"Mensagem de teste enviada para o Chat ID {req.telegram_chat_id.strip()}.",
    }


@app.post("/api/telegram/send")
def send_telegram_endpoint(req: TelegramSendRequest) -> dict[str, Any]:
    ok, err_msg, _ = send_telegram_detailed(
        req.telegram_token,
        req.telegram_chat_id,
        req.text.strip()[:2000],
    )
    if not ok:
        raise HTTPException(
            status_code=400,
            detail=err_msg or "Falha ao enviar mensagem pelo Telegram.",
        )
    return {
        "ok": True,
        "sent": True,
        "resolved_chat_id": req.telegram_chat_id.strip(),
        "message": f"Mensagem enviada para {req.telegram_chat_id.strip()}.",
    }


@app.post("/api/telegram/detect-chat")
def detect_telegram_chat(req: TelegramDetectRequest) -> dict[str, Any]:
    token = req.telegram_token.strip()
    if not token:
        raise HTTPException(status_code=400, detail="Informe o Bot Token.")
    try:
        me = requests.get(f"https://api.telegram.org/bot{token}/getMe", timeout=8).json()
        if not me.get("ok"):
            raise HTTPException(status_code=400, detail="Bot Token inválido.")
        bot_user = me["result"].get("username", "seu_bot")
        updates = requests.get(f"https://api.telegram.org/bot{token}/getUpdates", timeout=8).json()
        if not updates.get("ok"):
            desc = str(updates.get("description") or "Erro ao consultar getUpdates.")
            raise HTTPException(status_code=400, detail=desc)
        chats = extract_chats_from_updates(updates.get("result", []))
        if not chats:
            raise HTTPException(
                status_code=404,
                detail=f'Bot @{bot_user} autenticado, mas sem mensagens recentes. Abra @{bot_user} no Telegram, envie /start (ou "oi") e clique em "Detectar Chat ID" novamente.',
            )
        return {
            "ok": True,
            "bot_username": bot_user,
            "bot_name": me["result"].get("first_name", "Bot"),
            "chats": chats,
            "message": f"Chat ID detectado para @{bot_user}: {chats[0]['chat_id']} ({chats[0]['title']}).",
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/candles")
def get_asset_candles(
    asset: Optional[str] = None,
    timeframe: int = 60,
    limit: int = 310,
) -> dict[str, Any]:
    safe_limit = max(1, min(350, int(limit or 310)))
    safe_tf = int(timeframe) if int(timeframe or 60) in ALLOWED_TIMEFRAMES else 60
    req_asset = (asset or "").strip().upper()

    with state.lock:
        if req_asset:
            for slot in state.slots:
                if slot["asset"].strip().upper() == req_asset and int(slot["timeframe"]) == safe_tf:
                    cached = slot.get("candles") or []
                    if cached:
                        return {
                            "asset": req_asset,
                            "timeframe": safe_tf,
                            "candles": cached[-safe_limit:],
                        }
        elif state.slots:
            first = state.slots[0]
            return {
                "asset": first["asset"],
                "timeframe": int(first["timeframe"]),
                "candles": (first.get("candles") or [])[-safe_limit:],
            }

        api = state.api if state.connected else None

    if api and req_asset:
        try:
            raw_candles = api.get_candles(req_asset, safe_tf, safe_limit, time.time())
            candles = [normalize_candle(c) for c in (raw_candles or [])]
            return {
                "asset": req_asset,
                "timeframe": safe_tf,
                "candles": candles[-safe_limit:],
            }
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Erro ao obter velas de {req_asset}: {exc}") from exc

    return {
        "asset": req_asset or (state.slots[0]["asset"] if state.slots else ""),
        "timeframe": safe_tf,
        "candles": [],
    }


@app.get("/api/signals")
def get_signals() -> list[dict[str, Any]]:
    with state.lock:
        return list(state.signals)
