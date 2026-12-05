# Generator image. Runs as a non-root user, needs no host folders, listens on port 7860.
# Build: docker build -t scalecraft-generator:local .
FROM mambaorg/micromamba:1.5-jammy
USER root
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
USER $MAMBA_USER
RUN micromamba install -y -n base -c conda-forge r-base r-plumber r-jsonlite r-curl r-later r-digest r-reticulate r-ggplot2 r-igraph \
      r-patchwork r-remotes compilers r-ggrepel r-tidyr r-purrr r-dplyr r-rstatix r-tibble r-ggpubr r-clue r-future r-future.apply \
      r-ggally r-glasso r-lavaan r-network r-progressr r-qgraph r-sna r-semplot r-glassofast && micromamba clean -a -y
ENV PATH=/opt/conda/bin:$PATH
RUN Rscript -e 'options(repos=c(laralee="https://laralee.r-universe.dev", CRAN="https://cloud.r-project.org")); install.packages("AIGENIE")'
# AIGENIE talks to the model providers through a small Python environment. Build it now, into a folder that is
# read-only at run time (the container cannot write to its own files).
USER root
RUN mkdir -p /opt/aigenie-data && chown $MAMBA_USER:$MAMBA_USER /opt/aigenie-data
USER $MAMBA_USER
RUN micromamba install -y -n base -c conda-forge python uv && micromamba clean -a -y
ENV R_USER_DATA_DIR=/opt/aigenie-data
RUN Rscript -e 'suppressMessages(library(AIGENIE)); ensure_aigenie_python(include_huggingface = FALSE)'
WORKDIR /home/mambauser/app
COPY --chown=$MAMBA_USER:$MAMBA_USER plumber.R run.R ./
ENV PORT=7860 MAX_CONCURRENT=2 HOME=/tmp
EXPOSE 7860
# Secrets (GENERATOR_SECRET, WEBHOOK_SECRET, WEBHOOK_ALLOWED_HOSTS) are supplied at start, never baked in.
# API keys arrive per job, stay in memory, and are dropped when the job ends.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS -H "x-service-secret: ${GENERATOR_SECRET}" http://127.0.0.1:${PORT}/health || exit 1
CMD ["Rscript", "run.R"]
