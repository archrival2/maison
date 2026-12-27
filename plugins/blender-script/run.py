# Run by Blender to run a person's script (maison's blender-script plugin). Blender alone doesn't let a script import the
# scripts beside it, and doesn't say which line of which file failed.
# Args after "--": the script, then the script's own arguments.
import os, runpy, sys, traceback

at = sys.argv.index("--") + 1
script = os.path.abspath(sys.argv.pop(at))
root = os.path.realpath(os.getcwd()) + os.sep  # now: the script may change folder
sys.path.insert(0, os.path.dirname(script))
sys.dont_write_bytecode = True
for stream in (sys.stdout, sys.stderr):  # on Windows, a name in another alphabet would end the script
    if hasattr(stream, "reconfigure"):
        stream.reconfigure(encoding="utf-8", errors="replace")


def fail(what, frames, code=1):
    """Says what went wrong and where: the last line that is in the files sent, not in Blender's own."""
    where = ""
    for name, line in frames:
        full = os.path.realpath(name)
        if full.startswith(root) and os.path.isfile(full):  # (Python's own can be "<frozen os>".)
            where = "%s:%s: " % (full[len(root):].replace(os.sep, "/"), line)
    sys.stdout.flush()
    # On a line of its own, also after a line that the script hasn't ended.
    print("\nMAISON_SCRIPT_ERROR %s%s" % (where, " ".join(what.split())), flush=True)
    sys.stderr.flush()
    os._exit(code)


try:
    runpy.run_path(script, run_name="__main__")
except BaseException as e:
    frames = [(f.filename, f.lineno) for f in traceback.extract_tb(e.__traceback__)]
    if isinstance(e, SystemExit):
        if e.code not in (None, 0):
            number = isinstance(e.code, int)
            fail("the script ended with exit code %d" % e.code if number else str(e.code), frames, (e.code & 255 or 1) if number else 1)
    else:
        tb = e.__traceback__
        while tb and tb.tb_frame.f_code.co_filename != script:  # not the lines that only started it
            tb = tb.tb_next
        traceback.print_exception(type(e), e, tb)
        if isinstance(e, SyntaxError):
            frames.append((e.filename or "", e.lineno))
        fail("".join(traceback.format_exception_only(type(e), e)[-1:]), frames)
