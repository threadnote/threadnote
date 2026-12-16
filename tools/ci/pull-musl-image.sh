# shellcheck shell=bash
# Source this file. It pulls MUSL_IMAGE and sets MUSL_IMAGE to the reference that worked.
# Docker Hub refuses pulls from hosted runners at times. Each MUSL_IMAGE has a digest, so the mirror serves the same image.
case "$MUSL_IMAGE" in
  *@sha256:*) ;;
  *) printf 'MUSL_IMAGE must have a digest.\n' >&2; exit 1 ;;
esac
if ! docker pull "$MUSL_IMAGE"; then
  case "$MUSL_IMAGE" in
    */*) MUSL_IMAGE="mirror.gcr.io/$MUSL_IMAGE" ;;
    *) MUSL_IMAGE="mirror.gcr.io/library/$MUSL_IMAGE" ;;
  esac
  docker pull "$MUSL_IMAGE"
fi
