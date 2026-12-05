# ScaleCraft generator service: HTTP job API around the AIGENIE R package (AGPL-3.0-or-later).
# This service is the ONLY place that runs AIGENIE. Source is published (see README) to meet the AGPL.
#
# Contract (identical to stub/server.mjs):
#   POST   /jobs      -> 202 {jobId}   body: {runId, provider, model, apiKey, constructName, domain,
#                                            operationalDefinition, audience, aspects[{name,definition,examples[]}],
#                                            itemsPerAspect, ratingScale[], webhookUrl}
#   GET    /jobs/:id  -> {status: queued|running|completed|failed|cancelled}
#   DELETE /jobs/:id  -> cancels (kills the worker process); no webhook is sent
#   GET    /health
# Every request needs header x-service-secret. On finish a signed webhook is POSTed to webhookUrl:
#   x-sc-timestamp, x-sc-signature = HMAC-SHA256(WEBHOOK_SECRET, "<ts>.<body>").
# One forked R process per job; at most MAX_CONCURRENT run at once, the rest wait as "queued".

suppressMessages({ library(plumber); library(jsonlite); library(digest); library(curl); library(later) })

SERVICE_SECRET <- Sys.getenv("GENERATOR_SECRET")
WEBHOOK_SECRET <- Sys.getenv("WEBHOOK_SECRET")
MAX_CONCURRENT <- as.integer(Sys.getenv("MAX_CONCURRENT", "2"))
MAX_QUEUE      <- as.integer(Sys.getenv("MAX_QUEUE", "20"))
MAX_BODY_BYTES <- as.integer(Sys.getenv("MAX_BODY_BYTES", "200000"))
# Results may only be reported to these hosts (comma separated). Fails closed: no list, no start.
ALLOWED_HOSTS  <- trimws(strsplit(Sys.getenv("WEBHOOK_ALLOWED_HOSTS"), ",")[[1]])
ALLOWED_HOSTS  <- ALLOWED_HOSTS[nzchar(ALLOWED_HOSTS)]
JOB_TIMEOUT    <- as.numeric(Sys.getenv("JOB_TIMEOUT_SECONDS", "900"))
STUB           <- identical(Sys.getenv("AIGENIE_STUB"), "true")  # canned items, for tests of this file
if (!nzchar(SERVICE_SECRET) || !nzchar(WEBHOOK_SECRET)) stop("GENERATOR_SECRET and WEBHOOK_SECRET must be set.")
if (length(ALLOWED_HOSTS) == 0) stop("WEBHOOK_ALLOWED_HOSTS must list the host(s) results may be sent to.")

jobs <- new.env()  # id -> list(status, spec, proc, started)

new_id <- function() { con <- file("/dev/urandom", open = "rb", raw = TRUE); on.exit(close(con)); paste(as.character(readBin(con, "raw", 16)), collapse = "") }
redact <- function(msg, key) if (nzchar(key)) gsub(key, "[redacted]", msg, fixed = TRUE) else msg

# ---- the AIGENIE call (runs inside the forked worker) -------------------------------------------
run_aigenie <- function(spec) {
  if (STUB) { if (startsWith(spec$apiKey, "HOLD-")) Sys.sleep(600); if (startsWith(spec$apiKey, "FAIL")) stop("The provider rejected the API key."); Sys.sleep(1); return(do.call(rbind, lapply(spec$aspects$name, function(a)
    data.frame(statement = paste("Stub item about", a), attribute = tolower(a), stringsAsFactors = FALSE)))) }
  suppressMessages(library(AIGENIE))
  type <- trimws(spec$constructName)
  themes <- trimws(as.character(spec$aspects$name))
  attrs <- stats::setNames(list(themes), type)

  ex <- NULL
  for (i in seq_along(themes)) {
    e <- spec$aspects$examples[[i]]
    if (length(e) > 0) ex <- rbind(ex, data.frame(type = type, attribute = themes[i], statement = trimws(as.character(e)), stringsAsFactors = FALSE))
  }
  attr_defs <- list()
  for (i in seq_along(themes)) {
    d <- spec$aspects$definition[i]
    if (!is.null(d) && !is.na(d) && nzchar(trimws(d))) attr_defs[[themes[i]]] <- trimws(d)
  }
  args <- list(
    item.attributes = attrs,
    model = spec$model,
    scale.title = type,
    item.type.definitions = if (nzchar(trimws(spec$operationalDefinition))) stats::setNames(list(trimws(spec$operationalDefinition)), type) else NULL,
    item.attribute.definitions = if (length(attr_defs)) attr_defs else NULL,
    item.examples = ex,
    response.options = if (length(spec$ratingScale) > 0) trimws(as.character(spec$ratingScale)) else NULL,
    domain = if (!is.null(spec$domain) && nzchar(spec$domain)) spec$domain else NULL,
    audience = if (!is.null(spec$audience) && nzchar(spec$audience)) spec$audience else NULL,
    target.N = as.integer(spec$itemsPerAspect) * length(themes),
    items.only = TRUE, plot = FALSE, silently = TRUE
  )
  if (identical(spec$provider, "anthropic")) args$anthropic.API <- spec$apiKey else args$openai.API <- spec$apiKey
  items <- do.call(AIGENIE, args)
  data.frame(statement = as.character(items$statement), attribute = as.character(items$attribute), stringsAsFactors = FALSE)
}

# ---- webhook ------------------------------------------------------------------------------------
post_webhook <- function(url, payload) {
  body <- toJSON(payload, auto_unbox = TRUE, null = "null")
  ts <- as.character(floor(as.numeric(Sys.time())))
  sig <- digest::hmac(WEBHOOK_SECRET, paste0(ts, ".", body), "sha256", serialize = FALSE)
  h <- new_handle(post = TRUE, postfields = charToRaw(as.character(body)), timeout = 30, followlocation = FALSE)
  handle_setheaders(h, "content-type" = "application/json", "x-sc-timestamp" = ts, "x-sc-signature" = sig)
  # Retry with backoff: a lost webhook would leave the run in progress until the web app expires it.
  for (attempt in 1:4) {
    ok <- tryCatch({ r <- curl_fetch_memory(url, handle = h); r$status_code >= 200 && r$status_code < 300 }, error = function(e) FALSE)
    if (ok) return(invisible(TRUE))
    message("webhook attempt ", attempt, " failed")
    if (attempt < 4) Sys.sleep(2^attempt)
  }
  invisible(FALSE)
}

finish <- function(id, status, items = NULL, error = NULL) {
  job <- jobs[[id]]
  job$status <- status
  job$spec$apiKey <- NULL  # drop the key from memory as soon as the job ends
  jobs[[id]] <- job
  if (status == "cancelled") return(invisible())
  payload <- list(runId = job$spec$runId, jobId = id, status = status)
  if (!is.null(items)) payload$items <- items
  if (!is.null(error)) payload$error <- error
  post_webhook(job$spec$webhookUrl, payload)
}

# ---- scheduler: start queued jobs, collect finished ones, enforce timeouts -----------------------
tick <- function() {
  on.exit(later::later(tick, 1), add = TRUE)  # always reschedule, even if this pass errors
  tryCatch(tick_once(), error = function(e) message("tick error: ", conditionMessage(e)))
}
tick_once <- function() {
  ids <- ls(jobs)
  running <- Filter(function(i) identical(jobs[[i]]$status, "running"), ids)
  for (id in running) tryCatch({
    job <- jobs[[id]]
    res <- parallel::mccollect(job$proc, wait = FALSE)
    if (!is.null(res)) {
      out <- res[[1]]
      key <- job$spec$apiKey
      if (inherits(out, "try-error") || is.null(out) || inherits(out, "error")) {
        msg <- if (inherits(out, "try-error")) as.character(out) else if (inherits(out, "error")) conditionMessage(out) else "The AIGENIE run returned nothing."
        finish(id, "failed", error = substr(redact(trimws(msg), key), 1, 500))
      } else {
        items <- lapply(seq_len(nrow(out)), function(r) list(aspect = out$attribute[r], text = out$statement[r]))
        finish(id, "completed", items = items)
      }
    } else if (as.numeric(Sys.time()) - job$started > JOB_TIMEOUT) {
      tools::pskill(job$proc$pid, tools::SIGKILL); parallel::mccollect(job$proc)
      finish(id, "failed", error = "The run took too long and was stopped.")
    }
  }, error = function(e) {
    message("job ", id, " error: ", conditionMessage(e))
    try(finish(id, "failed", error = "The service hit an internal error while finishing this run."), silent = TRUE)
  })
  n_running <- length(Filter(function(i) identical(jobs[[i]]$status, "running"), ls(jobs)))
  queued <- Filter(function(i) identical(jobs[[i]]$status, "queued"), ls(jobs))
  queued <- queued[order(sapply(queued, function(i) jobs[[i]]$created))]
  for (id in queued) {
    if (n_running >= MAX_CONCURRENT) break
    job <- jobs[[id]]
    spec <- job$spec
    job$proc <- parallel::mcparallel(tryCatch(run_aigenie(spec), error = function(e) e), silent = TRUE)
    job$status <- "running"; job$started <- as.numeric(Sys.time())
    jobs[[id]] <- job
    n_running <- n_running + 1
  }
}
later::later(tick, 1)

# ---- HTTP ---------------------------------------------------------------------------------------
#* @filter auth
function(req, res) {
  given <- req$HTTP_X_SERVICE_SECRET
  # Compare hashes so the check does not leak how many leading characters were right.
  h <- function(x) digest::digest(as.character(x), algo = "sha256", serialize = FALSE)
  if (is.null(given) || !identical(h(given), h(SERVICE_SECRET))) { res$status <- 401; return(list(error = "unauthorized")) }
  plumber::forward()
}

#* @get /health
#* @serializer json list(auto_unbox = TRUE)
function() list(status = "ok")

#* @post /jobs
#* @serializer json list(auto_unbox = TRUE)
function(req, res) {
  bad <- function(msg, code = 400) { res$status <- code; list(error = msg) }
  if (nchar(req$postBody, type = "bytes") > MAX_BODY_BYTES) return(bad("Request too large", 413))
  spec <- tryCatch(fromJSON(req$postBody, simplifyVector = TRUE, simplifyDataFrame = TRUE), error = function(e) NULL)
  if (is.null(spec) || is.null(spec$runId) || is.null(spec$webhookUrl) || is.null(spec$apiKey)) return(bad("Missing fields"))
  if (!spec$provider %in% c("openai", "anthropic")) return(bad("Unsupported provider"))
  host <- tryCatch({ u <- curl::curl_parse_url(spec$webhookUrl); if (u$scheme %in% c("http", "https")) tolower(u$host) else NA_character_ }, error = function(e) NA_character_)
  if (is.na(host) || !(host %in% tolower(ALLOWED_HOSTS))) return(bad("Result address is not allowed"))
  # One total for everything not finished (waiting or running), so a quick burst cannot slip past the cap.
  statuses <- vapply(ls(jobs), function(i) jobs[[i]]$status, "")
  if (sum(statuses %in% c("queued", "running")) >= MAX_CONCURRENT + MAX_QUEUE) return(bad("The generator is busy. Please try again shortly.", 429))
  if (!is.data.frame(spec$aspects) || nrow(spec$aspects) < 2) return(bad("At least two aspects are required"))
  # examples arrive as a list-column; normalise
  if (is.null(spec$aspects$examples)) spec$aspects$examples <- replicate(nrow(spec$aspects), character(0), simplify = FALSE)
  if (is.null(spec$aspects$definition)) spec$aspects$definition <- NA_character_
  id <- new_id()
  jobs[[id]] <- list(status = "queued", spec = spec, created = as.numeric(Sys.time()))
  res$status <- 202
  list(jobId = id)
}

#* @get /jobs/<id>
#* @serializer json list(auto_unbox = TRUE)
function(id, res) {
  job <- jobs[[id]]
  if (is.null(job)) { res$status <- 404; return(list(error = "not found")) }
  list(status = job$status)
}

#* @delete /jobs/<id>
#* @serializer json list(auto_unbox = TRUE)
function(id, res) {
  job <- jobs[[id]]
  if (is.null(job)) { res$status <- 404; return(list(error = "not found")) }
  if (job$status %in% c("queued", "running")) {
    if (identical(job$status, "running")) { tools::pskill(job$proc$pid, tools::SIGKILL); try(parallel::mccollect(job$proc), silent = TRUE) }
    finish(id, "cancelled")
  }
  list(status = jobs[[id]]$status)
}
