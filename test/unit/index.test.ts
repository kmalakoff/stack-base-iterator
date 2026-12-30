import assert from 'assert';
import Pinkie from 'pinkie-promise';
import { defer } from '../../src/lib/defer.ts';
import createIterator from '../lib/create-iterator.cjs';

const MAX_STACK = 100000;

// Node 0.8 compatible array creation
function range(n: number): number[] {
  const arr: number[] = [];
  for (let i = 0; i < n; i++) arr.push(i);
  return arr;
}

describe('stack safety and liveness', () => {
  (() => {
    // patch and restore promise
    if (typeof global === 'undefined') return;
    const globalPromise = global.Promise;
    before(() => {
      global.Promise = Pinkie;
    });
    after(() => {
      global.Promise = globalPromise;
    });
  })();

  it('destroy iterator', () => {
    const iterator = createIterator([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    iterator.destroy();
    assert.equal(iterator.isDone(), true);
  });

  it('no stack overflow with sync callbacks (concurrency 1)', (done) => {
    const results: number[] = [];
    const iterator = createIterator(range(MAX_STACK));
    iterator.forEach(
      (value: number, callback: (err?: Error | null) => void) => {
        results.push(value);
        callback(); // Sync callback - trampoline should prevent overflow
      },
      { callbacks: true, concurrency: 1 },
      (err?: Error | null) => {
        if (err) return done(err);
        assert.equal(results.length, MAX_STACK);
        // Verify order is preserved
        assert.equal(results[0], 0);
        assert.equal(results[MAX_STACK - 1], MAX_STACK - 1);
        done();
      }
    );
  });

  it('no stack overflow with sync callbacks (concurrency 10)', (done) => {
    const results: number[] = [];
    const iterator = createIterator(range(MAX_STACK));
    iterator.forEach(
      (value: number, callback: (err?: Error | null) => void) => {
        results.push(value);
        callback(); // Sync callback
      },
      { callbacks: true, concurrency: 10 },
      (err?: Error | null) => {
        if (err) return done(err);
        assert.equal(results.length, MAX_STACK);
        // With concurrency > 1, order may vary but all items should be present
        assert.deepEqual(
          results.slice().sort((a, b) => a - b),
          range(MAX_STACK)
        );
        done();
      }
    );
  });

  it('no stack overflow with sync callbacks (concurrency Infinity)', (done) => {
    const results: number[] = [];
    const iterator = createIterator(range(MAX_STACK));
    iterator.forEach(
      (value: number, callback: (err?: Error | null) => void) => {
        results.push(value);
        callback(); // Sync callback
      },
      { callbacks: true, concurrency: Infinity },
      (err?: Error | null) => {
        if (err) return done(err);
        assert.equal(results.length, MAX_STACK);
        done();
      }
    );
  });

  it('order preserved with sync callbacks (concurrency 1)', (done) => {
    const results: number[] = [];
    const iterator = createIterator([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    iterator.forEach(
      (value: number, callback: (err?: Error | null) => void) => {
        results.push(value);
        callback(); // Sync callback - trampoline should not affect order
      },
      { callbacks: true, concurrency: 1 },
      (err?: Error | null) => {
        if (err) return done(err);
        // Order must be preserved exactly
        assert.deepEqual(results, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        done();
      }
    );
  });

  it('order preserved with sync promise callbacks (concurrency 1)', async () => {
    const results: number[] = [];
    const iterator = createIterator([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await iterator.forEach(
      (value: number) => {
        results.push(value);
        // Sync return - no callback
      },
      { concurrency: 1 }
    );
    // Order must be preserved exactly
    assert.deepEqual(results, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('order preserved across trampoline boundary (concurrency 1)', (done) => {
    // Create enough items to trigger the trampoline (> 1000)
    const count = 2000;
    const results: number[] = [];
    const iterator = createIterator(range(count));
    iterator.forEach(
      (value: number, callback: (err?: Error | null) => void) => {
        results.push(value);
        callback(); // Sync callback
      },
      { callbacks: true, concurrency: 1 },
      (err?: Error | null) => {
        if (err) return done(err);
        // Order must be preserved exactly even across trampoline yields
        assert.deepEqual(results, range(count));
        done();
      }
    );
  });

  it('forEach with promise mode (no callbacks) completes', (done) => {
    // This tests the pattern used by tar-iterator, zip-iterator, etc.
    // forEach uses promise mode (no callbacks: true) - sync processing
    const results: number[] = [];
    const iterator = createIterator([1, 2, 3, 4, 5]);

    iterator.forEach(
      (value: number) => {
        results.push(value);
        // Promise mode - sync return, no callback
      },
      { concurrency: 1 },
      (err?: Error | null, isDone?: boolean) => {
        if (err) return done(err);
        assert.deepEqual(results, [1, 2, 3, 4, 5]);
        assert.equal(isDone, true);
        done();
      }
    );
  });

  it('handles next callback called multiple times (buggy iterator)', (done) => {
    // This tests robustness against buggy iterators that call callbacks twice
    // (like tar-iterator's nextEntry which has onEnd/onError not wrapped in once())
    const results: number[] = [];
    const iterator = createIterator([]);

    // Simulate tar-iterator pattern: each entry pushes the next entry getter
    // and calls callback with its value. Buggy behavior: callback called twice.
    function pushEntry(value: number, isLast: boolean) {
      iterator.push((_iter: unknown, cb: (err: Error | null, result?: IteratorResult<number, null>) => void) => {
        // Push next entry before calling callback (like tar-iterator does)
        if (!isLast) {
          pushEntry(value + 1, value + 1 >= 3);
        }
        // First call - return the value
        cb(null, { done: false, value: value });
        // Second call - simulating onEnd/onError firing after onEntry
        // This should be ignored, not cause pending to go negative
        cb(null, { done: true, value: null });
      });
    }
    // Start with first entry
    pushEntry(1, false);

    iterator.forEach(
      (value: number) => {
        results.push(value);
      },
      { concurrency: 1 },
      (err?: Error | null, isDone?: boolean) => {
        if (err) return done(err);
        assert.deepEqual(results, [1, 2, 3]);
        assert.equal(isDone, true);
        // pending should never go negative
        assert.ok(iterator.pending >= 0, `pending went negative: ${iterator.pending}`);
        done();
      }
    );
  });

  it('deferred push during callback keeps iterator alive', (done) => {
    // This tests the "missed window" fix - deferred work that pushes items
    // prevents the iterator from ending, allowing a subsequent forEach to process them
    const results: number[] = [];
    const iterator = createIterator([1, 2, 3]);
    let deferredPushed = false;

    iterator.forEach(
      (value: number, callback: (err?: Error | null) => void) => {
        results.push(value);
        // When we process the last item (3), schedule deferred work to push more
        if (value === 3 && !deferredPushed) {
          deferredPushed = true;
          defer(() => {
            // Push more work - this keeps the iterator alive
            // Note: stack is LIFO, so push 5 first to get order 4, 5
            iterator.push((_iter: unknown, cb: (err: Error | null, result?: IteratorResult<number, null>) => void) => cb(null, { done: false, value: 5 }));
            iterator.push((_iter: unknown, cb: (err: Error | null, result?: IteratorResult<number, null>) => void) => cb(null, { done: false, value: 4 }));
          });
        }
        callback();
      },
      { callbacks: true, concurrency: 1 },
      (err?: Error | null, isDone?: boolean) => {
        if (err) return done(err);
        // First forEach processes items 1, 2, 3
        assert.deepEqual(results, [1, 2, 3]);
        // Iterator should NOT be done (items were pushed)
        assert.equal(isDone, false);
        assert.equal(iterator.isDone(), false);

        // Second forEach processes the remaining items
        iterator.forEach(
          (value: number, callback: (err?: Error | null) => void) => {
            results.push(value);
            callback();
          },
          { callbacks: true, concurrency: 1 },
          (err2?: Error, isDone2?: boolean) => {
            if (err2) {
              done(err2.message);
              return;
            }
            // Now all 5 items should be processed (LIFO order: 4 then 5)
            assert.deepEqual(results, [1, 2, 3, 4, 5]);
            assert.equal(isDone2, true);
            done();
          }
        );
      }
    );
  });
});
