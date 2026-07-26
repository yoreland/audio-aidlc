"""
In-process event bus for real-time dashboard updates.

The bus fans out events to every connected WebSocket client and keeps a short
history so a newly connected client can render recent activity immediately.

Thread-safety: spec generation runs in a ThreadPoolExecutor worker thread while
the asyncio event loop serves HTTP/WebSocket traffic. publish() may therefore be
called from a non-async thread, so the actual fan-out onto asyncio.Queue objects
is bounced back onto the bound event loop with loop.call_soon_threadsafe().
"""

import asyncio
import threading
import time
from collections import deque
from typing import Any, Dict, List, Optional

HISTORY_LIMIT = 200
QUEUE_LIMIT = 200


class EventBus:
    """Thread-safe publish/subscribe hub for dashboard events."""

    def __init__(self, history_limit: int = HISTORY_LIMIT) -> None:
        self._history: deque = deque(maxlen=history_limit)
        self._subscribers: List[asyncio.Queue] = []
        self._lock = threading.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._seq = 0

    # Loop binding

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        """Remember the serving event loop so background threads can publish."""
        with self._lock:
            self._loop = loop

    # Subscription management

    def subscribe(self) -> asyncio.Queue:
        """Create and register a new subscriber queue."""
        queue: asyncio.Queue = asyncio.Queue(maxsize=QUEUE_LIMIT)
        with self._lock:
            self._subscribers.append(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        """Remove a subscriber queue. Safe to call more than once."""
        with self._lock:
            if queue in self._subscribers:
                self._subscribers.remove(queue)

    def subscriber_count(self) -> int:
        """Number of currently registered subscribers."""
        with self._lock:
            return len(self._subscribers)

    # Publishing

    def publish(self, event_type: str, data: Dict[str, Any]) -> Dict[str, Any]:
        """
        Publish an event to history and to all subscribers.

        Safe to call from any thread. Returns the published event envelope.
        """
        with self._lock:
            self._seq += 1
            event = {
                "type": event_type,
                "ts": time.time(),
                "seq": self._seq,
                "data": data,
            }
            self._history.append(event)
            loop = self._loop

        if loop is not None:
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is not loop:
                # Called from a worker thread: hop onto the serving loop.
                try:
                    loop.call_soon_threadsafe(self._fanout, event)
                    return event
                except RuntimeError:
                    # Loop already closed; fall through to direct fan-out.
                    pass

        self._fanout(event)
        return event

    def _fanout(self, event: Dict[str, Any]) -> None:
        """Push an event onto every subscriber queue, dropping the oldest first."""
        with self._lock:
            subscribers = list(self._subscribers)

        for queue in subscribers:
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                # A stuck client must never stall generation: drop its oldest event.
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
                try:
                    queue.put_nowait(event)
                except asyncio.QueueFull:
                    pass

    # History

    def history(self, limit: int = 50) -> List[Dict[str, Any]]:
        """Return up to `limit` most recent events, oldest first."""
        with self._lock:
            items = list(self._history)
        if limit <= 0:
            return []
        return items[-limit:]

    def reset(self) -> None:
        """Clear history, subscribers and the sequence counter (used by tests)."""
        with self._lock:
            self._history.clear()
            self._subscribers.clear()
            self._seq = 0
            self._loop = None


# Module-level singleton shared by the FastAPI app and the task store listener.
bus = EventBus()
