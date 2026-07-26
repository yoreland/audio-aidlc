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
import logging
import threading
import time
from collections import deque
from typing import Any, Dict, List, Optional

HISTORY_LIMIT = 200
QUEUE_LIMIT = 200

logger = logging.getLogger(__name__)


class EventBus:
    """Thread-safe publish/subscribe hub for dashboard events."""

    def __init__(self, history_limit: int = HISTORY_LIMIT) -> None:
        self._history: deque = deque(maxlen=history_limit)
        self._subscribers: List[asyncio.Queue] = []
        self._lock = threading.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._seq = 0
        # Events discarded by drop-oldest backpressure, per subscriber queue.
        # Keyed by id(queue) so the queue object itself stays garbage collectable.
        self._drops: Dict[int, int] = {}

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
            self._drops[id(queue)] = 0
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        """Remove a subscriber queue. Safe to call more than once."""
        with self._lock:
            if queue in self._subscribers:
                self._subscribers.remove(queue)
            self._drops.pop(id(queue), None)

    def subscriber_count(self) -> int:
        """Number of currently registered subscribers."""
        with self._lock:
            return len(self._subscribers)

    def drops(self, queue: asyncio.Queue) -> int:
        """
        How many events were discarded for this subscriber by backpressure.

        The WebSocket handler compares this against the count it last reported so
        a client learns about the gap instead of silently missing events.
        """
        with self._lock:
            return self._drops.get(id(queue), 0)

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

        if loop is None:
            # bind_loop() was never called (or reset() dropped the binding). Fan out
            # directly so nothing is lost, but say so: an off-loop caller in this
            # state touches asyncio.Queue from a foreign thread and never wakes the
            # waiting handler.
            logger.warning(
                "EventBus.publish(%s) with no bound event loop; "
                "subscribers may not be woken until the next event",
                event_type,
            )
        else:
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
                dropped = 0
                try:
                    queue.get_nowait()
                    dropped = 1
                except asyncio.QueueEmpty:
                    pass
                try:
                    queue.put_nowait(event)
                except asyncio.QueueFull:
                    dropped += 1
                if dropped:
                    with self._lock:
                        key = id(queue)
                        if key in self._drops:
                            self._drops[key] += dropped

    # History

    def history(self, limit: int = 50) -> List[Dict[str, Any]]:
        """Return up to `limit` most recent events, oldest first."""
        with self._lock:
            items = list(self._history)
        if limit <= 0:
            return []
        return items[-limit:]

    def last_seq(self) -> int:
        """Sequence number of the most recently published event (0 if none)."""
        with self._lock:
            return self._seq

    def reset(self) -> None:
        """Clear history, subscribers and the sequence counter (used by tests)."""
        with self._lock:
            self._history.clear()
            self._subscribers.clear()
            self._drops.clear()
            self._seq = 0
            self._loop = None


# Module-level singleton shared by the FastAPI app and the task store listener.
bus = EventBus()
