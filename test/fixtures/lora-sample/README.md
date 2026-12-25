A sample for `maison lora`: eight questions with short answers, as prompt / completion pairs.

    maison lora test/fixtures/lora-sample/qa.jsonl             # the tiny model (random weights, nothing downloaded)
    maison lora qa.jsonl --model /models/some-small-model --steps 200    # a model folder on the machine

The tiny model only shows the plugin works end to end: its loss drops on any data, and it answers nothing.
