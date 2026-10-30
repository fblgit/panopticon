.PHONY: all install deps build link unlink test lint typecheck start stop status clean

all: build

# Install deps, build, and put the `panopticon` bin on PATH
install: deps build link

deps:
	npm install

build:
	npm run build
	chmod +x dist/src/cli.js

# Symlinks the `panopticon` bin into npm's global bin dir
link: build
	npm link

unlink:
	npm unlink -g @juanako/panopticon

test:
	npm test

lint:
	npm run lint

typecheck:
	npm run typecheck

start:
	node dist/src/cli.js start

stop:
	node dist/src/cli.js stop

status:
	node dist/src/cli.js status

clean:
	rm -rf dist
