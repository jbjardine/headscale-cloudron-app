FROM python:3.13-alpine
RUN apk add --no-cache su-exec && adduser -S -H -s /sbin/nologin cloudron && mkdir -p /app/code
COPY relay.py start.sh /app/code/
RUN chmod +x /app/code/start.sh
EXPOSE 8080
CMD ["/app/code/start.sh"]
