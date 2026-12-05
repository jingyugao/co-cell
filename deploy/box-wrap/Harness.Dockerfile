FROM scratch

ARG HARNESS_REVISION
LABEL io.cellbox.harness.revision=$HARNESS_REVISION
COPY harness.tar.gz /harness.tar.gz
