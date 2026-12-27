FROM registry:3@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2 AS distribution
FROM haproxy:3.5.0-alpine@sha256:74094db2855f3ed2186c22eefd87335c15f5b791497f1fc3d3a69fee97dfef09
USER root
RUN apk add --no-cache python3
USER 99:99
COPY --from=distribution /bin/registry /bin/registry
COPY packages/scripts/src/registry /cleanup
COPY argocd/applications/registry/haproxy.cfg /proxy.cfg
COPY argocd/applications/registry/registry-configmap.yaml /registry-configmap.yaml
COPY argocd/applications/registry/deployment.yaml /deployment.yaml
COPY argocd/applications/registry/tests/write-gate.py /test.py
COPY argocd/applications/registry/tests/distribution-cache.py /cache-test.py
ENTRYPOINT ["python3", "/test.py"]
