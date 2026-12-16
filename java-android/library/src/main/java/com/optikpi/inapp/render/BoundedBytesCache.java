package com.optikpi.inapp.render;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

/** LRU cache of downloaded image bodies, bounded by entry count and total bytes. */
public final class BoundedBytesCache {
  public static final int DEFAULT_MAX_ENTRIES = 8;

  /** Eight responses at the per-download cap still fit under the bitmap cache byte budget. */
  public static final long DEFAULT_MAX_BYTES = BoundedBitmapCache.DEFAULT_MAX_BYTES;

  private final int maxEntries;
  private final long maxBytes;
  private long bytes;
  private final LinkedHashMap<String, byte[]> entries = new LinkedHashMap<>(16, 0.75f, true);

  public BoundedBytesCache() {
    this(DEFAULT_MAX_ENTRIES, DEFAULT_MAX_BYTES);
  }

  public BoundedBytesCache(int maxEntries, long maxBytes) {
    this.maxEntries = Math.max(1, maxEntries);
    this.maxBytes = Math.max(1, maxBytes);
  }

  public synchronized byte[] get(String url) {
    return entries.get(url);
  }

  public synchronized void put(String url, byte[] body) {
    byte[] previous = entries.remove(url);
    if (previous != null) {
      bytes -= previous.length;
    }
    long size = body.length;
    if (size > maxBytes) {
      entries.clear();
      entries.put(url, body);
      bytes = size;
      return;
    }
    entries.put(url, body);
    bytes += size;
    Iterator<Map.Entry<String, byte[]>> it = entries.entrySet().iterator();
    while ((entries.size() > maxEntries || bytes > maxBytes) && it.hasNext()) {
      Map.Entry<String, byte[]> eldest = it.next();
      if (eldest.getValue() == body) {
        break;
      }
      bytes -= eldest.getValue().length;
      it.remove();
    }
  }
}