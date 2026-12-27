FROM haproxy:3.5.0-alpine@sha256:74094db2855f3ed2186c22eefd87335c15f5b791497f1fc3d3a69fee97dfef09
USER root
RUN apk add --no-cache python3
USER 99:99
COPY tests/upload-pacing.py /test.py
COPY haproxy.cfg /proxy.cfg
ENTRYPOINT ["python3", "/test.py"]
CMD ["/proxy.cfg"]
