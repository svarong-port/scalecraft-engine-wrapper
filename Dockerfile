# Generator service for a Hugging Face Docker Space (port 7860, uid 1000). NOT built in CI; see README.
FROM mambaorg/micromamba:1.5-jammy
USER root
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
USER $MAMBA_USER
RUN micromamba install -y -n base -c conda-forge r-base r-plumber r-jsonlite r-curl r-later r-digest r-reticulate r-ggplot2 r-igraph \
      r-patchwork r-remotes compilers r-ggrepel r-tidyr r-purrr r-dplyr r-rstatix r-tibble r-ggpubr r-clue r-future r-future.apply \
      r-ggally r-glasso r-lavaan r-network r-progressr r-qgraph r-sna r-semplot r-glassofast && micromamba clean -a -y
ARG MAMBA_DOCKERFILE_ACTIVATE=1
RUN Rscript -e 'options(repos=c(laralee="https://laralee.r-universe.dev", CRAN="https://cloud.r-project.org")); install.packages("AIGENIE")'
WORKDIR /home/mambauser/app
COPY --chown=$MAMBA_USER:$MAMBA_USER plumber.R run.R ./
ENV PORT=7860 MAX_CONCURRENT=3
EXPOSE 7860
# GENERATOR_SECRET and WEBHOOK_SECRET come from Space secrets. No API keys are stored: users' keys arrive per job and are dropped when the job ends.
CMD ["micromamba", "run", "-n", "base", "Rscript", "run.R"]
