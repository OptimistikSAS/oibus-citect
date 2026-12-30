/*
 * A fake CtApi.dll for the tests of the helper, written from the public documentation of CtAPI. It contains no AVEVA code,
 * and only knows the functions the helper calls. It is never shipped.
 *
 * Every call that matters is appended to the file named by FAKE_CTAPI_LOG, so that the tests can check the queries sent, and
 * that every search and connection is closed.
 *
 * Servers (ctOpen): "refused" fails with the Windows error 233, "hang" does not answer for 20 s, "slow" is opened after 2 s, any
 * other one at once.
 * Trends: see find_trend(). Alarms: see find_alarm(). Tables: Trend and DigAlm, the others are empty.
 */
#define _CRT_SECURE_NO_WARNINGS
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef PLAIN_NAMES /* exported by the linker (see build.cmd): dllexport would add the decorated names */
#define EXPORT
#else
#define EXPORT __declspec(dllexport)
#endif
#define CITECT_ERROR 0x10000000
#define OBJECT_NOT_FOUND (CITECT_ERROR + 347)
#define TAG_NOT_FOUND (CITECT_ERROR + 424)
#define PROPERTY_NOT_FOUND (CITECT_ERROR + 348)
#define NO_SERVER_FOUND (CITECT_ERROR + 281)
#define UNREADABLE "<unreadable>" /* the value of a property that exists, but fails with NO_SERVER_FOUND */
#define MAX_FIELDS 8

/* In a DLL of its own: CtApi.dll needs others, found next to it */
__declspec(dllimport) int fake_dependency(void);

typedef struct {
  int count;
  const char *names[MAX_FIELDS];
  char *values[MAX_FIELDS];
} Record;

typedef struct {
  Record *records;
  int count;
  int capacity;
  int position;
  DWORD end_error; /* the error given once past the last record */
} Search;

typedef struct {
  BOOL lost;
} Connection;

static CRITICAL_SECTION lock;

BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID reserved) {
  if (reason == DLL_PROCESS_ATTACH) InitializeCriticalSection(&lock);
  return TRUE;
}

static void log_call(const char *format, ...) {
  char path[MAX_PATH];
  FILE *file;
  va_list arguments;
  if (!GetEnvironmentVariableA("FAKE_CTAPI_LOG", path, sizeof path)) return;
  EnterCriticalSection(&lock);
  file = fopen(path, "a");
  if (file) {
    va_start(arguments, format);
    vfprintf(file, format, arguments);
    va_end(arguments);
    fputc('\n', file);
    fclose(file);
  }
  LeaveCriticalSection(&lock);
}

static Record *add_record(Search *search) {
  if (search->count == search->capacity) {
    search->capacity = search->capacity ? search->capacity * 2 : 64;
    search->records = realloc(search->records, search->capacity * sizeof(Record));
  }
  memset(&search->records[search->count], 0, sizeof(Record));
  return &search->records[search->count++];
}

static void add_field(Record *record, const char *name, const char *value) {
  record->names[record->count] = name;
  record->values[record->count++] = _strdup(value);
}

static void add_number(Record *record, const char *name, const char *format, double value) {
  char text[64];
  sprintf(text, format, value);
  add_field(record, name, text);
}

/* `milliseconds` since 1970 */
static Record *add_timed(Search *search, long long milliseconds) {
  Record *record = add_record(search);
  char text[32];
  sprintf(text, "%lld", milliseconds / 1000);
  add_field(record, "DATETIME", text);
  sprintf(text, "%lld", milliseconds % 1000);
  add_field(record, "MSECONDS", text);
  return record;
}

static void add_sample(Search *search, long long milliseconds, const char *value, int quality) {
  Record *record = add_timed(search, milliseconds);
  add_field(record, "VALUE", value);
  add_number(record, "QUALITY", "%.0f", quality);
}

static void add_state(Search *search, long long milliseconds, int value, const char *comment) {
  Record *record = add_timed(search, milliseconds);
  add_number(record, "VALUE", "%.0f", value);
  if (comment) add_field(record, "COMMENT", comment);
}

static void free_search(Search *search) {
  int i, j;
  for (i = 0; i < search->count; i++)
    for (j = 0; j < search->records[i].count; j++) free(search->records[i].values[j]);
  free(search->records);
  free(search);
}

/*
 * C1.FT101: a sample every 10 s at .250, its value the seconds since 1970 modulo 100, and the ones around the interval.
 * C1.QUALITY: one sample of each quality, ending with the Windows "not found" error. C1.BROKEN: an error after two samples. C1.SLOW: 200 samples, one every 50 ms.
 * C1.STUCK: no answer for 20 s. C1.LOST: the connection is lost, for good. C1.EMPTY: no sample. Others: tag not found.
 */
static DWORD find_trend(Connection *connection, Search *search, const char *query) {
  long long end, sample, time;
  double period;
  int end_ms, samples, display_mode, data_mode, i;
  char tag[128];
  if (sscanf(query, "TRNQUERY,%lld,%d,%lf,%d,%127[^,],%d,%d", &end, &end_ms, &period, &samples, tag, &display_mode, &data_mode) != 7) return CITECT_ERROR + 257;
  if (!(display_mode & 4194304) || data_mode != 1) return CITECT_ERROR + 257;
  end = end * 1000 + end_ms;
  time = end - (long long)(period * (samples - 1) * 1000);
  if (!strcmp(tag, "C1.FT101")) {
    char value[32];
    for (sample = (time / 10000 - 1) * 10000 + 250; sample <= end + 10000; sample += 10000) {
      sprintf(value, "%lld.5", (sample / 1000) % 100);
      add_sample(search, sample, value, 0x112);
    }
    return 0;
  }
  if (!strcmp(tag, "C1.QUALITY")) {
    search->end_error = ERROR_NOT_FOUND;
    add_sample(search, end - 6000, "12.", 0x112);      /* good */
    add_sample(search, end - 5000, "0", 0x002);        /* bad */
    add_sample(search, end - 4000, "0", 0x202);        /* not available */
    add_sample(search, end - 3000, "0", 0x302);        /* gated */
    add_sample(search, end - 2000, "0", 0x000);        /* no value: to be ignored */
    add_sample(search, end - 1000, "-1.5e3", 0x1112);  /* good, partial */
    return 0;
  }
  if (!strcmp(tag, "C1.BROKEN")) {
    add_sample(search, end - 2000, "1", 0x112);
    add_sample(search, end - 1000, "2", 0x112);
    search->end_error = CITECT_ERROR + 256;
    return 0;
  }
  if (!strcmp(tag, "C1.SLOW")) {
    for (i = 0; i < 200; i++) add_sample(search, end - 200 + i, "1", 0x112);
    return 0;
  }
  if (!strcmp(tag, "C1.STUCK")) {
    Sleep(20000);
    return 0;
  }
  if (!strcmp(tag, "C1.LOST")) {
    connection->lost = TRUE;
    return ERROR_BROKEN_PIPE;
  }
  return strcmp(tag, "C1.EMPTY") ? TAG_NOT_FOUND : OBJECT_NOT_FOUND;
}

/*
 * C1.LSH101: off long before the interval, then unacknowledged off just before it, on 1 s after its start (with a comment),
 * acknowledged at 2 s, off at 3 s. They are given out of order. C1.QUIET: no state. Others: tag not found.
 */
static DWORD find_alarm(Search *search, const char *query) {
  long long start, end;
  double period;
  int start_ms, end_ms;
  char database[32], tag[128];
  if (sscanf(query, "ALMQUERY,%31[^,],%127[^,],%lld,%d,%lld,%d,%lf", database, tag, &start, &start_ms, &end, &end_ms, &period) != 7) return CITECT_ERROR + 257;
  if (!strcmp(tag, "C1.QUIET")) return OBJECT_NOT_FOUND;
  if (strcmp(tag, "C1.LSH101") || strcmp(database, "DigAlm")) return TAG_NOT_FOUND;
  start = start * 1000 + start_ms;
  add_state(search, start - 60000, 0x11, NULL);
  add_state(search, start - 1, 0x01, NULL);
  add_state(search, start + 2000, 0x19, NULL);
  add_state(search, start + 1000, 0x09, "D\xE9" "faut pompe"); /* "Défaut pompe" in Windows-1252 */
  add_state(search, start + 3000, 0x15, NULL);
  return 0;
}

static void add_trend(Search *search, const char *cluster, const char *tag, const char *comment, const char *unit) {
  Record *record = add_record(search);
  add_field(record, "TAG", tag);
  add_field(record, "CLUSTER", cluster);
  add_field(record, "COMMENT", comment);
  add_field(record, "ENG_UNITS", unit);
  add_field(record, "SAMPLEPER", "00:00:10");
}

/*
 * Trend: FT101 and LONG in the cluster C1, FT201 in C2. Some filters give other trends: TAG=NOTAG one without the property,
 * TAG=BADTAG and TAG=BADCOMMENT one whose property cannot be read, and TAG=BIG 40 of 1 MB.
 */
static DWORD find_table(Search *search, const char *table, const char *filter, const char *cluster) {
  BOOL first = !cluster || !*cluster || !strcmp(cluster, "C1");
  BOOL second = !cluster || !*cluster || !strcmp(cluster, "C2");
  if (!strcmp(table, "Trend")) {
    static char long_comment[6001];
    memset(long_comment, 'x', 6000);
    if (!strcmp(filter, "TAG=NOTAG")) {
      add_field(add_record(search), "CLUSTER", "C1");
      return 0;
    }
    if (!strcmp(filter, "TAG=BADTAG")) {
      add_trend(search, "C1", "FT101", "", "");
      add_trend(search, "C1", UNREADABLE, "", "");
      return 0;
    }
    if (!strcmp(filter, "TAG=BADCOMMENT")) {
      add_trend(search, "C1", "FT101", UNREADABLE, "");
      return 0;
    }
    if (!strcmp(filter, "TAG=BIG")) {
      int i;
      char *big_comment = malloc(1000001);
      memset(big_comment, 'x', 1000000);
      big_comment[1000000] = 0;
      for (i = 0; i < 40; i++) add_trend(search, "C1", "BIG", big_comment, "");
      free(big_comment);
      return 0;
    }
    if (first) add_trend(search, "C1", "FT101", "D\xE9" "bit pompe", "m\xB3/h"); /* "Débit pompe", "m³/h" */
    if (first && strcmp(filter, "TAG=FT*")) add_trend(search, "C1", "LONG", long_comment, "");
    if (second) add_trend(search, "C2", "FT201", "", "m\xB3/h");
    return search->count ? 0 : OBJECT_NOT_FOUND;
  }
  if (!strcmp(table, "DigAlm") && first) {
    Record *record = add_record(search);
    add_field(record, "TAG", "LSH101");
    add_field(record, "CLUSTER", "C1");
    add_field(record, "NAME", "LSH 101");
    add_field(record, "DESC", "Tank level high");
    add_field(record, "CATEGORY", "3");
    return 0;
  }
  return OBJECT_NOT_FOUND;
}

EXPORT BOOL WINAPI ctSetManagedBinDirectory(LPCSTR path) {
  log_call("ctSetManagedBinDirectory %s", path);
  return TRUE;
}

EXPORT HANDLE WINAPI ctOpen(LPCSTR computer, LPCSTR user, LPCSTR password, DWORD mode) {
  Connection *connection;
  log_call("ctOpen %s %s %s %lu", computer ? computer : "NULL", user ? user : "NULL", password ? "***" : "NULL", mode);
  if (fake_dependency() != 42) {
    SetLastError(ERROR_INVALID_FUNCTION);
    return NULL;
  }
  if (computer && !strcmp(computer, "hang")) Sleep(20000);
  if (computer && !strcmp(computer, "slow")) Sleep(2000);
  if (computer && !strcmp(computer, "refused")) {
    SetLastError(ERROR_PIPE_NOT_CONNECTED);
    return NULL;
  }
  connection = calloc(1, sizeof(Connection));
  return connection;
}

EXPORT BOOL WINAPI ctClose(HANDLE connection) {
  log_call("ctClose");
  free(connection);
  return TRUE;
}

EXPORT HANDLE WINAPI ctFindFirstEx(HANDLE handle, LPCSTR table, LPCSTR filter, LPCSTR cluster, HANDLE *object, DWORD flags) {
  Connection *connection = handle;
  Search *search;
  DWORD error;
  if (connection->lost) {
    SetLastError(ERROR_BROKEN_PIPE);
    return NULL;
  }
  search = calloc(1, sizeof(Search));
  search->end_error = OBJECT_NOT_FOUND;
  if (!strncmp(table, "TRNQUERY,", 9)) error = find_trend(connection, search, table);
  else if (!strncmp(table, "ALMQUERY,", 9)) error = find_alarm(search, table);
  else error = find_table(search, table, filter, cluster);
  if (!error && !search->count) error = OBJECT_NOT_FOUND;
  log_call("ctFindFirstEx %s|%s|%s%s", table, filter ? filter : "NULL", cluster ? cluster : "NULL", error ? " failed" : "");
  if (error) {
    free_search(search);
    SetLastError(error);
    return NULL;
  }
  *object = &search->records[0];
  return search;
}

EXPORT BOOL WINAPI ctFindNext(HANDLE handle, HANDLE *object) {
  Search *search = handle;
  if (search->count == 200) Sleep(50); /* C1.SLOW */
  if (search->count == 40) Sleep(20); /* TAG=BIG */
  if (search->position + 1 >= search->count) {
    SetLastError(search->end_error);
    return FALSE;
  }
  *object = &search->records[++search->position];
  return TRUE;
}

EXPORT BOOL WINAPI ctFindClose(HANDLE search) {
  log_call("ctFindClose");
  free_search(search);
  return TRUE;
}

EXPORT BOOL WINAPI ctGetProperty(HANDLE object, LPCSTR name, void *data, DWORD length, DWORD *result_length, DWORD type) {
  Record *record = object;
  int i;
  if (type != 129 /* DBTYPE_STR */) {
    SetLastError(ERROR_INVALID_PARAMETER);
    return FALSE;
  }
  for (i = 0; i < record->count; i++) {
    if (!_stricmp(record->names[i], name)) {
      DWORD needed = (DWORD)strlen(record->values[i]) + 1;
      if (!strcmp(record->values[i], UNREADABLE)) {
        SetLastError(NO_SERVER_FOUND);
        return FALSE;
      }
      if (result_length) *result_length = needed;
      strncpy(data, record->values[i], length);
      if (needed <= length) return TRUE;
      ((char *)data)[length - 1] = 0;
      SetLastError(ERROR_MORE_DATA);
      return FALSE;
    }
  }
  if (result_length) *result_length = 0;
  SetLastError(PROPERTY_NOT_FOUND);
  return FALSE;
}
