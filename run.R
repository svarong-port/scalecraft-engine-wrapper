# Start the service: Rscript run.R   (PORT defaults to 7860, the Hugging Face Spaces port)
library(plumber)
pr <- plumb("plumber.R")
pr$run(host = "0.0.0.0", port = as.integer(Sys.getenv("PORT", "7860")))
