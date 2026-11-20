# Tidal: Adaptive Sparse Attention for Long-Document Question Answering

Mira Okafor, Daniel Reyes and Lin Zhao. Northbridge Institute of Technology.

*This paper is a fictional example written for testing a document question-answering system.*

## Abstract

Answering questions about long documents requires models that can read tens of thousands of tokens without exhausting accelerator memory. We present Tidal, an attention mechanism that routes each query token to a small, content-dependent set of windows instead of attending to the whole sequence. On LongQA-Bench, Tidal improves answer F1 by 4.1 points over a dense-attention baseline while reducing peak memory by 63% on 64k-token inputs. Tidal also processes inputs 2.4 times faster at that length. We release code and trained checkpoints under the Apache 2.0 license.

## 1 Introduction

Researchers increasingly ask questions about entire papers, contracts and reports rather than about short passages. Dense self-attention scales quadratically with sequence length, so a 64k-token document needs roughly sixteen times more attention memory than a 16k-token one. Existing sparse attention methods fix the attention pattern in advance, for example by combining a sliding window with a few global tokens [3]. Fixed patterns work well when the relevant evidence is local, but question answering often needs to connect a question to a single distant sentence.

Our key observation is that the windows a token needs to attend to can be predicted cheaply from the content itself. A question about a dataset needs the experimental section, not the acknowledgments. Tidal therefore learns to route attention.

We make three contributions:

1. Window routing, a learned and differentiable mechanism that selects k attention windows per token.
2. Tidal gates, which decide per layer how much routed attention to mix with local attention.
3. An evaluation on LongQA-Bench and CourtDocs showing better accuracy at a fraction of the memory.

## 2 Related Work

Sparse transformers reduce the cost of attention with fixed patterns such as strided, dilated or block-local attention [1, 2]. Global-token approaches add a handful of tokens that attend everywhere [3]. Retrieval-augmented models instead select passages with a separate retriever before reading them [4]; this keeps the reader small but makes the retriever a single point of failure. Routing transformers cluster queries and keys with k-means [5], which is closest to our work. Unlike clustering, window routing keeps contiguous windows intact, which preserves local syntax and makes the kernels efficient on GPUs.

## 3 Method

### 3.1 Window Routing

We split the input into non-overlapping windows of 256 tokens. Each window is summarized by the mean of its key vectors. For every query token, a router scores all window summaries with a dot product and keeps the top k windows, with k = 8 in all experiments. The query then attends only to the tokens inside the selected windows and to its own local window. Because the number of windows grows linearly with sequence length, routing costs 𝒪(n · n/256) dot products, which is negligible compared with dense attention for the lengths we study.

To make the discrete top-k choice trainable, we use a straight-through estimator: the forward pass uses the hard selection while the backward pass uses the softmax over window scores.

### 3.2 Tidal Gates

Not every layer benefits from long-range attention. Lower layers mostly model syntax and work well with local attention alone. Each layer therefore has a scalar gate g, computed from the mean hidden state, that mixes the two outputs:

```
def tidal_layer(x, g):
    local = local_attention(x)

    routed = routed_attention(x, top_k=8)
    return g * routed + (1 - g) * local
```

We found that gates in the first four layers converge to values below 0.1, so routed attention is effectively disabled there.

### 3.3 Training Objective

We train with the standard answer-span cross-entropy loss plus a load-balancing term that discourages the router from always choosing the same windows. The balancing term is weighted by 0.01. Without it, the router collapsed onto the first windows of the document in early experiments.

## 4 Experimental Setup

### 4.1 Datasets

LongQA-Bench contains 12,400 questions over 3,100 documents with an average length of 41,000 tokens. Every answer is a span of the document, and 18% of the questions are deliberately unanswerable from the document. CourtDocs is a smaller benchmark of 2,050 questions about court rulings, with an average document length of 23,000 tokens. We use the official train, validation and test splits of both datasets.

### 4.2 Baselines

We compare against a dense-attention reader with FlashAttention, a sliding-window reader with global tokens, and a retrieve-then-read pipeline that uses BM25 to select twenty passages. All baselines use the same 1.3 billion parameter backbone as Tidal.

### 4.3 Implementation Details

Models were trained on 8 NVIDIA A100 GPUs for 36 hours. We used the AdamW optimizer with a learning rate of 2e-4, a linear warm-up over the first 2,000 steps and a batch size of 64. The training data consisted of 1.2 million question-answer pairs drawn from the training splits of both datasets.

## 5 Results

### 5.1 Main Results

Table 1 summarizes accuracy and efficiency on the LongQA-Bench test split at 64k tokens.

| Model | F1 | Peak memory (GB) | Throughput (docs/s) |
| --- | --- | --- | --- |
| Dense attention | 61.3 | 74.2 | 1.0 |
| Sliding window + global | 59.8 | 22.9 | 2.7 |
| BM25 retrieve-then-read | 57.6 | 9.4 | 3.1 |
| Tidal (ours) | 65.4 | 27.5 | 2.4 |

Tidal is the most accurate model and uses 63% less peak memory than dense attention. The retrieve-then-read baseline is the most efficient, but it fails when the answer depends on evidence that BM25 does not rank in its top twenty passages. On CourtDocs, Tidal reaches 58.9 F1 compared with 55.2 for dense attention.

### 5.2 Ablations

Removing the Tidal gates and always mixing routed and local attention equally reduces F1 by 2.7 points. Replacing learned routing with randomly chosen windows reduces F1 by 9.8 points, which shows that the router does more than add capacity. Increasing k from 8 to 16 improves F1 by only 0.3 points while doubling the routing cost.

## 6 Limitations

Tidal has several limitations. It was evaluated only on English documents. Its advantage shrinks on short inputs: below 2,000 tokens, dense attention is just as fast and slightly more accurate. Window routing also struggles with tables, because a table cell's meaning depends on headers that may sit in a different window. Finally, our experiments use a single model size, so we do not know how the gains change at larger scales.

## 7 Conclusion

Tidal shows that learned, content-dependent routing of attention windows lets a reader handle long documents accurately and efficiently. Future work includes routing across multiple documents and applying Tidal to code repositories.

## Acknowledgments

This work was supported by the Northbridge Research Fund under grant NB-2291. We thank the CourtDocs maintainers for early access to the test split.

## References

[1] A. Author and B. Author. Generating long sequences with sparse transformers. Fictional Proceedings, 2019.

[2] C. Author. Blockwise self-attention for long document understanding. Fictional Journal, 2020.

[3] D. Author and E. Author. Long-document transformers with global tokens. Fictional Conference, 2020.

[4] F. Author. Retrieval-augmented reading for open-domain question answering. Fictional Workshop, 2020.

[5] G. Author. Efficient content-based sparse attention with routing. Fictional Transactions, 2021.
