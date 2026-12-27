# The qtest-needsenv app (apply-lib.sh builds it twice: V=1 and V=2). Never pulled, never pushed beyond the
# throwaway fixture registry; the check's cleanup removes both tags.
FROM busybox:1.36
ARG V=1
ENV QT_V=${V}
LABEL quietus-test="1"
COPY run.sh /run.sh
CMD ["sh", "/run.sh"]
